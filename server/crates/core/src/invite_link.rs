//! Where an invitation link points.
//!
//! The link of an invitation starts with the address the operator set up for the service
//! (`PENFII_PUBLIC_URL`), never with the address the inviting person happens to be connected through:
//! an administrator who reaches Penfii over an SSH tunnel or a local address would otherwise hand out a
//! link nobody else can open. The web copy, the e-mail and the MCP answer all take their base from here.
//!
//! An address that the invited person cannot use gives no link: a loopback address is only reachable
//! from the machine itself, and plain HTTP on any other address is not a way to open Penfii (the web
//! app does not start there). In both cases the invitation is still made and the caller is told what
//! to set up ([`LinkProblem`]).

use url::{Host, Url};

/// Why no link can be made from the configured service address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkProblem {
    /// `PENFII_PUBLIC_URL` is not set.
    NotSet,
    /// It is not an origin (`https://host[:port]`, no path, query or fragment).
    Invalid,
    /// It names this machine (`localhost`, `127.0.0.1`, `[::1]`): other people cannot open it.
    Loopback,
    /// It is plain `http://` on an address other than loopback: not a supported way to open Penfii.
    InsecureHttp,
}

impl LinkProblem {
    /// A fixed word for the problem, the same in the web API, MCP and the logs.
    pub fn code(self) -> &'static str {
        match self {
            Self::NotSet => "public_url_not_set",
            Self::Invalid => "public_url_invalid",
            Self::Loopback => "public_url_loopback",
            Self::InsecureHttp => "public_url_insecure_http",
        }
    }
}

/// The base of invitation links, decided once from the service address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteLinks {
    base: Result<String, LinkProblem>,
}

impl InviteLinks {
    /// From the value of `PENFII_PUBLIC_URL` (`None`: not set).
    pub fn from_public_url(value: Option<&str>) -> Self {
        Self {
            base: value.map_or(Err(LinkProblem::NotSet), usable_origin),
        }
    }

    /// From the process environment.
    pub fn from_env() -> Self {
        let value = crate::config::get(&crate::config::process_env, "PENFII_PUBLIC_URL");
        Self::from_public_url(value.as_deref())
    }

    /// The link that opens the invitation with this secret, or why there is none.
    pub fn link(&self, token: &str) -> Result<String, LinkProblem> {
        self.base
            .as_ref()
            .map(|origin| format!("{origin}/invite/{token}"))
            .map_err(|problem| *problem)
    }

    /// What is wrong with the configured address, if anything.
    pub fn problem(&self) -> Option<LinkProblem> {
        self.base.as_ref().err().copied()
    }
}

fn usable_origin(value: &str) -> Result<String, LinkProblem> {
    let trimmed = value.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(LinkProblem::NotSet);
    }
    let url = Url::parse(trimmed).map_err(|_| LinkProblem::Invalid)?;
    let plain_http = match url.scheme() {
        "https" => false,
        "http" => true,
        _ => return Err(LinkProblem::Invalid),
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.path().is_empty() || url.path() == "/")
    {
        return Err(LinkProblem::Invalid);
    }
    let Some(host) = url.host() else {
        return Err(LinkProblem::Invalid);
    };
    if is_loopback(&host) {
        return Err(LinkProblem::Loopback);
    }
    if plain_http {
        return Err(LinkProblem::InsecureHttp);
    }
    Ok(trimmed.to_string())
}

fn is_loopback(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(name) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost" || name.ends_with(".localhost")
        }
        Host::Ipv4(address) => address.is_loopback() || address.is_unspecified(),
        Host::Ipv6(address) => address.is_loopback() || address.is_unspecified(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(value: Option<&str>) -> Result<String, LinkProblem> {
        InviteLinks::from_public_url(value).link("T")
    }

    #[test]
    fn an_https_service_address_gives_the_link_whatever_the_trailing_slash() {
        let expected = Ok("https://penfii.example.com/invite/T".to_string());
        assert_eq!(link(Some("https://penfii.example.com")), expected);
        assert_eq!(link(Some("https://penfii.example.com/")), expected);
        assert_eq!(
            link(Some(" https://penfii.example.com:8443 ")),
            Ok("https://penfii.example.com:8443/invite/T".to_string())
        );
    }

    #[test]
    fn an_address_other_people_cannot_use_gives_no_link() {
        assert_eq!(link(None), Err(LinkProblem::NotSet));
        assert_eq!(link(Some("")), Err(LinkProblem::NotSet));
        for loopback in [
            "http://localhost:8080",
            "https://localhost",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
            "https://app.localhost",
            "http://0.0.0.0:8080",
        ] {
            assert_eq!(
                link(Some(loopback)),
                Err(LinkProblem::Loopback),
                "{loopback}"
            );
        }
        for plain in ["http://192.168.1.10:8080", "http://penfii.example.com"] {
            assert_eq!(link(Some(plain)), Err(LinkProblem::InsecureHttp), "{plain}");
        }
    }

    #[test]
    fn a_value_that_is_not_an_origin_is_invalid() {
        for bad in [
            "penfii.example.com",
            "ftp://penfii.example.com",
            "https://penfii.example.com/app",
            "https://penfii.example.com?x=1",
            "https://penfii.example.com#top",
            "https://user:pw@penfii.example.com",
        ] {
            assert_eq!(link(Some(bad)), Err(LinkProblem::Invalid), "{bad}");
        }
    }

    #[test]
    fn problems_have_fixed_codes() {
        assert_eq!(LinkProblem::NotSet.code(), "public_url_not_set");
        assert_eq!(LinkProblem::Loopback.code(), "public_url_loopback");
        assert_eq!(LinkProblem::InsecureHttp.code(), "public_url_insecure_http");
        assert_eq!(LinkProblem::Invalid.code(), "public_url_invalid");
        assert!(
            InviteLinks::from_public_url(Some("https://x.example"))
                .problem()
                .is_none()
        );
    }
}
