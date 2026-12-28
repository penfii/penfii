//! A read of a page is several statements, and a page is found either live or in the trash. A restore or a delete that
//! commits between them must not make the read find it in neither.
//!
//! Each test fixes the order: the reader's connections wait inside their first look at a page, after that statement
//! has its snapshot, until the change has committed.

use super::docs::{api, make_doc};
use super::inbox::member;
use super::{World, workspace};
use axum::http::StatusCode;
use penfii_core::CoreError;
use penfii_core::{docs, files};
use serde_json::{Value, json};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, raw_sql};
use uuid::Uuid;

const GATE: i64 = 71_000;

/// `doc_pages` becomes a view that asks for the gate once for every statement of a gated connection that looks at it,
/// whether or not it finds a row. Everyone else reads and writes the page as before.
const INSTALL_GATE: &str = "
    CREATE FUNCTION penfii.qa_gate() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
    BEGIN
        IF current_setting('application_name') = 'qa-gated' THEN
            PERFORM pg_advisory_xact_lock_shared(71000);
        END IF;
        RETURN true;
    END $$;
    CREATE SCHEMA qa_rows;
    ALTER TABLE penfii.doc_pages SET SCHEMA qa_rows;
    CREATE VIEW penfii.doc_pages AS SELECT * FROM qa_rows.doc_pages WHERE (SELECT penfii.qa_gate());
";

struct Scene {
    world: World,
    gated: PgPool,
    workspace: Uuid,
    /// The person who reads: a manager of the page.
    reader: Uuid,
    outsider: Uuid,
    page: Uuid,
}

impl Scene {
    async fn new(pool: PgPool) -> Scene {
        let world = World::new(pool).await;
        let ws = workspace(&world, &format!("qa-snapshot-{}", Uuid::new_v4())).await;
        let owner = world.owner_cookie.clone();
        let (reader, _) = member(&world, ws, "qa-reader").await;
        let (outsider, _) = member(&world, ws, "qa-outsider").await;
        // A page the reader may not open, which the read page links to: showing the link to them replaces it, with a
        // key that is made on first use.
        let hidden = make_doc(
            &world,
            &owner,
            ws,
            "Hidden",
            json!({"visibility": "RESTRICTED"}),
        )
        .await;
        let page = make_doc(
            &world,
            &owner,
            ws,
            "Read me",
            json!({
                "visibility": "RESTRICTED",
                "participants": [{"userId": reader, "role": "MANAGER"}],
                "contentMd": format!("see [there](penfii:doc/{})", hidden["id"].as_str().unwrap()),
            }),
        )
        .await;
        let id = page["id"].as_str().unwrap();
        let (status, version) = api(
            &world,
            "POST",
            &owner,
            &format!("/v1/docs/{id}/versions"),
            Some(json!({"expectedRevisionNo": page["revisionNo"]})),
        )
        .await;
        assert!(status.is_success(), "{version}");
        raw_sql(INSTALL_GATE).execute(&world.pool).await.unwrap();
        let gated = PgPoolOptions::new()
            .max_connections(2)
            .connect_with(
                (*world.pool.connect_options())
                    .clone()
                    .application_name("qa-gated"),
            )
            .await
            .unwrap();
        let page = Uuid::parse_str(id).unwrap();
        Scene {
            world,
            gated,
            workspace: ws,
            reader,
            outsider,
            page,
        }
    }

    /// A file of the page, as an upload into it leaves the rows.
    async fn file(&self) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO penfii.files (id, workspace_id, storage_key, filename, byte_size, state, created_by)
             VALUES ($1, $2, $3, 'plan.pdf', 3, 'AVAILABLE', $4)",
        )
        .bind(id)
        .bind(self.workspace)
        .bind(format!("qa/{id}"))
        .bind(self.world.owner_id)
        .execute(&self.world.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO penfii.doc_page_files (page_id, file_id) VALUES ($1, $2)")
            .bind(self.page)
            .bind(id)
            .execute(&self.world.pool)
            .await
            .unwrap();
        id
    }

    /// The download of `file`, up to the object it would be served from.
    fn download(
        &self,
        who: Uuid,
        file: Uuid,
    ) -> impl Future<Output = Result<String, CoreError>> + Send + use<> {
        let pool = self.gated.clone();
        async move {
            files::locate_owned(&pool, who, file)
                .await
                .map(|source| source.filename)
        }
    }

    async fn trash(&self) {
        let path = format!("/v1/docs/{}", self.page);
        let (status, body) =
            api(&self.world, "DELETE", &self.world.owner_cookie, &path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    }

    async fn restore(&self) {
        let path = format!("/v1/docs/{}/restore", self.page);
        let (status, body) = api(&self.world, "POST", &self.world.owner_cookie, &path, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// Runs `read` on the gated connections and `change` after the read's first look at the page and before its next.
    async fn with_change_during<T: Send + 'static>(
        &self,
        read: impl Future<Output = T> + Send + 'static,
        change: impl Future<Output = ()>,
    ) -> T {
        let mut gate = self.world.pool.acquire().await.unwrap();
        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(GATE)
            .execute(&mut *gate)
            .await
            .unwrap();
        let read = tokio::spawn(read);
        while !read.is_finished() {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND application_name = 'qa-gated' AND wait_event_type = 'Lock'",
            )
            .fetch_one(&self.world.pool)
            .await
            .unwrap();
            if waiting > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(!read.is_finished(), "the read did not stop at the gate");
        change.await;
        sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(GATE)
            .execute(&mut *gate)
            .await
            .unwrap();
        read.await.unwrap()
    }

    fn get(&self, who: Uuid) -> impl Future<Output = Result<Value, CoreError>> + Send + use<> {
        let (pool, page) = (self.gated.clone(), self.page);
        async move { docs::get(&pool, who, page).await }
    }

    fn versions(&self) -> impl Future<Output = Result<Value, CoreError>> + Send + use<> {
        let (pool, who, page) = (self.gated.clone(), self.reader, self.page);
        async move { docs::history::list_versions(&pool, who, page, None, None).await }
    }

    fn version(&self) -> impl Future<Output = Result<Value, CoreError>> + Send + use<> {
        let (pool, who, page) = (self.gated.clone(), self.reader, self.page);
        async move { docs::history::get_version(&pool, who, page, 1).await }
    }

    fn readable(&self) -> impl Future<Output = Result<bool, CoreError>> + Send + use<> {
        let (pool, who, page) = (self.gated.clone(), self.reader, self.page);
        async move { docs::readable(&pool, who, page).await }
    }

    fn new_version(&self, who: Uuid) -> impl Future<Output = Result<(), CoreError>> + Send + use<> {
        let (pool, page) = (self.gated.clone(), self.page);
        async move {
            docs::history::create_version(&pool, who, page, 1)
                .await
                .map(drop)
        }
    }

    fn move_to_top(&self, who: Uuid) -> impl Future<Output = Result<(), CoreError>> + Send + use<> {
        let (pool, page) = (self.gated.clone(), self.page);
        async move {
            docs::move_page(&pool, who, page, None, None)
                .await
                .map(drop)
        }
    }

    fn reference(&self) -> impl Future<Output = Result<Value, CoreError>> + Send + use<> {
        let (pool, who, page) = (self.gated.clone(), self.reader, self.page);
        let workspace = self.workspace;
        async move { docs::resolve_references(&pool, who, workspace, vec![("DOC".into(), page)]).await }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_restored_while_it_is_read_is_read_as_it_was_in_the_trash(pool: PgPool) {
    let scene = &Scene::new(pool).await;
    scene.trash().await;

    let page = scene
        .with_change_during(scene.get(scene.reader), scene.restore())
        .await
        .unwrap();
    assert!(page["trash"].is_object(), "{page}");
    assert_eq!(page["rights"]["edit"], false, "{page}");
    assert!(
        page["contentMd"]
            .as_str()
            .unwrap()
            .contains("penfii:restricted/"),
        "{page}"
    );

    scene.trash().await;
    let versions = scene
        .with_change_during(scene.versions(), scene.restore())
        .await
        .unwrap();
    assert_eq!(versions["items"].as_array().unwrap().len(), 1, "{versions}");

    scene.trash().await;
    let version = scene
        .with_change_during(scene.version(), scene.restore())
        .await
        .unwrap();
    assert_eq!(version["versionNo"], 1, "{version}");

    scene.trash().await;
    assert!(
        scene
            .with_change_during(scene.readable(), scene.restore())
            .await
            .unwrap()
    );

    scene.trash().await;
    let reference = scene
        .with_change_during(scene.reference(), scene.restore())
        .await
        .unwrap();
    assert_eq!(reference["items"][0]["trashed"], true, "{reference}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_trashed_while_it_is_read_is_read_as_it_was_live(pool: PgPool) {
    let scene = &Scene::new(pool).await;

    let page = scene
        .with_change_during(scene.get(scene.reader), scene.trash())
        .await
        .unwrap();
    assert!(page["trash"].is_null(), "{page}");
    assert_eq!(page["rights"]["edit"], true, "{page}");

    scene.restore().await;
    let versions = scene
        .with_change_during(scene.versions(), scene.trash())
        .await
        .unwrap();
    assert_eq!(versions["items"].as_array().unwrap().len(), 1, "{versions}");

    scene.restore().await;
    let version = scene
        .with_change_during(scene.version(), scene.trash())
        .await
        .unwrap();
    assert_eq!(version["versionNo"], 1, "{version}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_person_without_access_finds_no_page_live_or_in_the_trash_or_between(pool: PgPool) {
    let scene = &Scene::new(pool).await;

    let live = scene
        .with_change_during(scene.get(scene.outsider), scene.trash())
        .await;
    assert!(matches!(live, Err(CoreError::NotFound)), "{live:?}");
    let trashed = scene
        .with_change_during(scene.get(scene.outsider), scene.restore())
        .await;
    assert!(matches!(trashed, Err(CoreError::NotFound)), "{trashed:?}");
}

async fn keys(scene: &Scene) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.mfa_instance_key")
        .fetch_one(&scene.world.pool)
        .await
        .unwrap()
}

/// The first hidden link a database shows may be in a Version: that read makes the key itself.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_first_hidden_link_may_be_read_in_a_version(pool: PgPool) {
    let scene = &Scene::new(pool).await;
    assert_eq!(keys(scene).await, 0);

    let version = scene.version().await.unwrap();
    assert!(
        version["contentMd"]
            .as_str()
            .unwrap()
            .contains("penfii:restricted/"),
        "{version}"
    );
    assert_eq!(keys(scene).await, 1);
}

/// With no key yet and a database that will not take one, a page with nothing to hide is still read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_that_hides_nothing_is_read_when_no_key_can_be_made(pool: PgPool) {
    let scene = &Scene::new(pool).await;
    raw_sql(
        "CREATE FUNCTION penfii.qa_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'no writes'; END $$;
         CREATE TRIGGER qa_refuse BEFORE INSERT ON penfii.mfa_instance_key
         FOR EACH ROW EXECUTE FUNCTION penfii.qa_refuse();",
    )
    .execute(&scene.world.pool)
    .await
    .unwrap();
    // The owner may open the page the link goes to, so the owner's read hides nothing.
    let owner = scene.world.owner_id;

    let page = docs::get(&scene.world.pool, owner, scene.page)
        .await
        .unwrap();
    assert_eq!(page["title"], "Read me", "{page}");
    let version = docs::history::get_version(&scene.world.pool, owner, scene.page, 1)
        .await
        .unwrap();
    assert_eq!(version["versionNo"], 1, "{version}");
    // Where a link has to be hidden there is no key to do it with: an error, never the link.
    let hidden = docs::get(&scene.world.pool, scene.reader, scene.page).await;
    assert!(hidden.is_err(), "{hidden:?}");
    assert_eq!(keys(scene).await, 0);
}

/// A write looks for the live page and, finding none, says why. A restore between the two must not turn a page that is
/// there into one that does not exist.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_write_that_met_the_trash_is_told_so_although_a_restore_commits_meanwhile(pool: PgPool) {
    let scene = &Scene::new(pool).await;
    let in_trash = |refused: Result<(), CoreError>| {
        assert!(
            matches!(&refused, Err(CoreError::Conflict { code, .. }) if *code == "doc_in_trash"),
            "{refused:?}"
        );
    };

    scene.trash().await;
    in_trash(
        scene
            .with_change_during(scene.new_version(scene.reader), scene.restore())
            .await,
    );
    scene.trash().await;
    in_trash(
        scene
            .with_change_during(scene.move_to_top(scene.reader), scene.restore())
            .await,
    );

    // For a person who may not read the page it is not there, in the trash or out of it.
    scene.trash().await;
    let refused = scene
        .with_change_during(scene.new_version(scene.outsider), scene.restore())
        .await;
    assert!(matches!(refused, Err(CoreError::NotFound)), "{refused:?}");
}

/// The files of a page are asked about the same way: who may read the page, live or in the trash.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_of_a_page_restored_while_it_is_downloaded_is_served(pool: PgPool) {
    let scene = &Scene::new(pool).await;
    let file = scene.file().await;
    scene.trash().await;

    let name = scene
        .with_change_during(scene.download(scene.reader, file), scene.restore())
        .await;
    assert_eq!(name.unwrap(), "plan.pdf");

    // Somebody who may not read the page gets the file in neither state, nor between them.
    let live = scene.download(scene.outsider, file).await;
    assert!(matches!(live, Err(CoreError::NotFound)), "{live:?}");
    scene.trash().await;
    let between = scene
        .with_change_during(scene.download(scene.outsider, file), scene.restore())
        .await;
    assert!(matches!(between, Err(CoreError::NotFound)), "{between:?}");
}
