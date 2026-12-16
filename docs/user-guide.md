# User guide

한국어: [사용자 가이드](user-guide.ko.md)

This guide follows the work most people do in Penfii, from joining a workspace to finding things again later. Button and menu names are the ones the English screens show; the [Korean guide](user-guide.ko.md) says the same things with the Korean names. To install or run Penfii, see [Self-hosting](self-hosting.md).

What you can do depends on your roles, which are noted where they matter and summarized in [Who can do what](#who-can-do-what).

## Contents

1. [Join a workspace](#1-join-a-workspace)
2. [Talk in channels and threads](#2-talk-in-channels-and-threads)
3. [Turn a message into a ticket](#3-turn-a-message-into-a-ticket)
4. [Manage tickets: assignee, State, Board and Table](#4-manage-tickets-assignee-state-board-and-table)
   - [4a. Copy, move or mirror a ticket](#4a-copy-move-or-mirror-a-ticket)
   - [4b. Workflow: States, transitions and rules](#4b-workflow-states-transitions-and-rules-project-admins)
5. [Link tickets and documents](#5-link-tickets-and-documents)
6. [Search](#6-search)
7. [Inbox, Watch and Later](#7-inbox-watch-and-later)
8. [Language and personal settings](#8-language-and-personal-settings)
9. [Who can do what](#who-can-do-what)
10. [Write with Markdown](user-guide/markdown.md)

## 1. Join a workspace

People join a workspace by invitation only; there is no public sign-up.

**If you were invited**

1. Open the invitation link you were given. It works for the e-mail address the invitation names. A link is shown to the inviter only once, so ask for a new one if yours is lost or has expired.
2. On **Accept invitation**, enter a **Display name** and a **Password** (15 to 128 characters), then choose **Join**. If that e-mail address already has an account, the page asks you to **Sign in to accept** instead, and brings you back to the invitation afterwards.
3. Choose **Continue** to reach **Workspaces**, then **Open** your workspace. Without an invitation, a new account sees **Waiting for an invitation**.

On later visits, sign in with **Log in**. A refused sign-in says only that the email or password is incorrect, whatever the reason, and suggests asking a workspace admin rather than trying again (repeated failures lock sign-in for a while). If your session ends while you are working (it expired, or it was ended on another device), the sign-in page says **Your session has expired** and offers **Log in again**. What you were writing is kept in this browser, and after you log in you are back on the same screen with it. If you lose access to what you are writing in (a ticket, a doc, a conversation or the whole workspace), the screen says so and whom to ask, and shows only your own unsent text, read-only, with **Copy**. A doc draft and a comment stay in this browser and come back if you get access again; other text is gone once you leave that screen. When the server sends e-mail, **Forgot your password?** sends a reset link that works once, for 30 minutes. Otherwise ask a workspace admin or the person who runs the server to set a new password.

**If you invite people** (workspace owner or admin)

1. Open **Settings**, then **Workspace** > **Invitations**, and choose **Invite member**.
2. Enter the **Email**, choose a **Role** (**Member**, **Admin** or **Owner**) and, if you want, a Team to join. Only a workspace owner can invite an admin or an owner.
3. Pass on the **Invitation link**. It is shown only now, and it is the same link whichever address you opened Penfii at. The server also mails it, but only when it has e-mail set up; the list shows **E-mail** as **Sent**, **Failed** or **Link only**. An address that already has a valid invitation is not invited again (its link keeps working); use **New link** if it needs a new one. If no link appears and the page names `PENFII_PUBLIC_URL`, the person who runs the server has to set it to the https address people open. In the same list, **New link** replaces a lost link and **Revoke invitation** cancels an invitation; for an invitation to an admin or owner, only a workspace owner can do either.

Joining a workspace does not open every project. A project opens only for people who take part in it; see [Who can do what](#who-can-do-what).

## 2. Talk in channels and threads

Open **Chat** in the left bar. **Channels** and **Direct messages** are listed in the sidebar. **+ New conversation** starts a **New direct message** or a **New group conversation**, and, for workspace owners and admins, a **New channel**. A project's admins make that project's channels with the **+** next to **Chat** in the project's sidebar (**Create channel**).

- **Public and private channels.** A public channel can be read by the people it is open to, but you must **Join** it before you can write (the page says so). A private channel is open only to the people in it. A channel manager adds people from **Add people** in the channel's **Channel settings**.
- **Writing.** Type Markdown in the message box and choose **Preview** to see how it will look. Press **Enter** to send a new message or **Shift+Enter** to add a line. Type **@** to mention a person or link to a ticket or document you can read. Choose **Attach file** or drop a file into the writing area. See [Write with Markdown](user-guide/markdown.md) for formatting and keyboard shortcuts. What you type is kept as a draft and follows you to another tab or device. When the same conversation is open twice, an empty box shows the newer draft at once; if the other tab or device replaced text you had here, the box says so and **Put my text back** restores it, and text you are still typing is kept, with **Use that draft** to take the other one.
- **Message actions.** Point at a message and open **Message actions**. You can **Copy**, **Create work** (see the next section), **Save for later**, **Mark unread from here** and open the **Thread**. With the keyboard, the first stop in a conversation is **Skip to the message box** (or **Skip to Join** in a channel you have not joined), so you need not pass every message's buttons. On your own messages you can also **Edit** and see **History**. **Delete** is offered for your own messages and, in a channel you manage, for others'. The quick reactions are 👍 ❤️ 😂 🎉 👀.
- **Unread messages.** A conversation with messages you have not read opens at the first of them, under a **New messages** line; only what has been on your screen counts as read. **Jump to latest** shows the newest and reads the rest; **First unread** at the top takes you back to the line. **Mark unread from here** puts the line at that message at once, and the conversation opens there next time. A link to a message always opens that message.
- **Threads.** Keep a discussion together by opening a message's **Thread** (or choosing its **Replies** count). Write in **Write a reply** and choose **Send**. **Watch thread** sends later replies to your Inbox.
- **Channel settings** (the gear next to a channel) is where the people who run a channel change visibility, people and incoming webhooks; others do not see the gear. Incoming webhooks show as one row ("Webhooks: 3", **Manage**); the list tells webhooks of the same name apart by when each was made and when its secret was last replaced. On a phone the star of a conversation is in the top bar. A message posted by a webhook carries an **Integration** mark and a plug picture beside its name, in the conversation, a thread, search and the Inbox: whoever set up the webhook chose that name, so it is never a person speaking. **Leave channel** takes you out of one.
- **Direct messages** go to one person or a small group and need no project or channel.

## 3. Turn a message into a ticket

A ticket is a piece of work in a project. You can make one straight from a message, so the conversation stays attached to the work.

1. Open **Message actions** on the message and choose **Create work**.
2. The **Create ticket** panel opens beside the chat with the text of the message filled in: the first line becomes the **Title** and the description quotes the whole message, as a starting point you can edit. You are the default assignee.
3. If the channel belongs to a project, the ticket is created in that project and channel. Otherwise you are asked to **Choose the Project for the Ticket** first. A project where you can only view (you are a Viewer) is listed as “(view only)” and cannot be chosen.
4. Edit what you need and choose **Create** (or press **Ctrl+Enter**). A new ticket always starts in the project's initial State. A note in the message's thread says that a ticket was created from it and shows the ticket as a reference: its key and title for people who may open it, a neutral mark for anyone else. If you are not a member of the channel you cannot write in its thread: the ticket is still created, and a note tells you the thread was not told (join the channel to post there).
5. The ticket remembers the message it was made from (every ticket made with **Create another** too). Its detail shows **Created from** with a link that opens that exact message, or the thread reply, however old it is. Only people who can read both the ticket and that conversation see the link; for everyone else the ticket looks as before, and a deleted message shows no link.

If the panel says you can only view the project, you need the Editor role in it (see [Who can do what](#who-can-do-what)). Closing the panel keeps what you typed for 14 days in this browser (**Reopen** brings it back); attached files are not kept.

### A ticket from a Doc

You can also make a ticket from a Doc you are reading, without copying text by hand.

1. **From the page.** Select the words (or triple-click a line) in the page body. A **Create ticket from selection** button appears (at the bottom edge on a touch screen, so the phone's own selection handles stay usable); with the keyboard press **Alt+Shift+T**. Only the saved page is used: unsaved text of someone's edit is never taken.
2. **From a comment.** Open the comment's **More actions** menu (it also holds **Edit** and **Delete**) and choose **Create ticket**.
3. The **Create ticket** panel opens beside the Doc, in the Doc's own Project when you may create there (otherwise you choose the Project first; a Project you can only view cannot be chosen). The **Title** is the first line, the description quotes the text exactly as shown (nothing in it turns into formatting) and ends with a link back: a Doc link for the page, the page's address with the comment for a comment. Change anything, or change the **Project** in the form: what you typed goes with you.
4. The Doc's title, quote and link go only into a Project whose readers can all read the Doc. When the Project reaches someone who cannot read the Doc, or that cannot be checked, the panel leaves them out and says why; what you typed stays, and choosing a safe Project again offers **Use the text from the Doc again**. The server checks this again when the ticket is created.
5. **Create** keeps you on the Doc. A notice names the ticket and offers **Open ticket**. Cancel, a failure or a retry keep the scroll position, the selection and what you typed. Nothing is written into the Doc or the comment; the link counts as a normal reference to the Doc for people who may read both.

You can also make a ticket from a project: choose **Create ticket** at the top of the project, or **Add ticket** on the **Work** tab (on the Board, at the top of the initial State's column).

## 4. Manage tickets: assignee, State, Board and Table

Open **Projects** and choose a project. A project has the tabs **Overview**, **Work**, **Planning**, **Timeline**, **Docs** and **Chat**. In **Planning**, **Create a Sprint** and **Create a Milestone** at the top each open a dialog; an ended Sprint's **Show report** opens its final report (burndown, scope changes and the result of each ticket). **My projects** lists the projects you take part in and **All projects** lists every project's name (you can open only those you take part in). **My Work**, under **Home**, collects the tickets that are **Assigned** to you, that you **Created** or that you are **Watching**.

On the **Work** tab, **Layout** switches between **Board**, **List** and **Table**. They show the same tickets.

- **Board.** One column per State. **Add ticket** in the initial State's column opens the **Create ticket** panel. Drag a card to another column to change its State, or select the card and press **Alt+←** or **Alt+→**. With **Manual order** the cards stand in the project's shared order, the same for everyone: drag a card up or down, or press **Alt+↑** / **Alt+↓**, to change it (a subtask moves among the subtasks of its parent). In the rest of this browser tab's session, the **Work** tab of a project opens with the search, filter and view you left there, and **Back** returns to the place in the list.
- **Table.** One row per ticket with columns such as **Key**, **Title**, **State**, **Assignee**, **Priority**, **Due** and **Sprint**. Use **Display** to choose the columns and density, **Filter** to narrow the list and **Group** to split it. Layout, density and columns are yours only; they do not change a shared view for others.
- **Ticket detail.** Choose a ticket to open its panel. The title and the description come first: in a narrow panel only **State**, **Assignee**, **Priority** and **Due date** are shown above them, and the rest (type, labels, requester, estimate, watchers, planning, schedule) is under **More properties**, whose button names the values set there; a wide panel or the full page shows every property beside the description. Set the **Assignee** and the **State** there (**Change state**), edit the **Description**, and use the **Comments**, **Activity** and **History** tabs. A comment you are writing (on a ticket or a document) stays in this browser until you post it, through a reload, a closed tab or the end of your session. A ticket can have a parent and subtasks, and can wait on other tickets. In **Create ticket** the **Parent** is asked right under the kind; with several to choose from, type part of a key or title to find one.
- **Why a move is refused.** A ticket cannot be completed while its subtasks or its predecessors are unfinished (the message tells you which), and a ticket whose parent is archived cannot be reopened until the parent is unarchived.
- **Read-only.** Without edit access in a project, boards and tickets are shown read-only and you cannot create or move tickets.

## 4a. Copy, move or mirror a ticket

Open a ticket and choose **More actions**. With edit access in the project you find three ways to take it to another project. They differ in what happens to the original:

| | **Copy** | **Move to project** | **Mirror** |
|---|---|---|---|
| Result | A new ticket in the target; the original stays | The same ticket now belongs to the target | The same ticket also shows as a card on the target's board |
| Key | The copy gets a new key | A new key in the target; the old key still finds it in search and links, and is never given to another ticket | Unchanged |
| Comments, files, history | Not copied (files only if you tick **Attachments**) | Kept | Stay with the ticket |
| You need | To create tickets in the target | Edit access in both projects | Edit access in the target |

- **Copy.** Choose the **Target Project**, adjust the **Title** and tick what to bring under **Also copy** (priority, type, labels, assignee, estimate, due date and schedule, attachments). The copy starts in the target's first State; pick another **Status** and the copy is moved there under the target workflow's rules. If the workflow does not allow it, nothing is created and you can choose another state. After copying, **Not copied** lists what could not carry over and why (for example a label the target does not have). The copy shows **Copied from** with the original's key only to people who can read the original.
- **Move to project.** Choose the **Target project**. States, types and labels are matched by name; anything that cannot be matched is asked for in the dialog, except a label the target has nothing for, which is left off (the dialog names those in one line). Choose whether sub-tickets move along (**Move with its sub-tickets**) or stay (**Move only this ticket and leave its sub-tickets**); a ticket with a parent can only leave that parent, so the dialog says so instead of asking. After the move a notice names the new key and stays until you close it, with **Open in** the target project. Links that cannot follow, such as the Sprint, Milestones and project pins, are listed, and you confirm them with **I understand these links are dropped.** Files in the description follow the ticket: people of the target can open them and people who only took part in the old project no longer can.
- **Mirror.** Choose the **Target project** and the **Board column**, then **Add mirror**. The card on the other board is marked **Mirror** and is not counted in that project's totals. Its State, text and people are the original's; moving the card there only changes its place on that board: drag it to another column or up and down among the Mirror cards of its column (they always sit after the column's own tickets), use **Move to column on this board**, or press Alt+←/→ (column) and Alt+↑/↓ (place) on the card. The List of that project shows the Mirrors in their own **Mirrors on this board** section, each with its source project, its source status and the column it is placed in; they are not the project's tickets and are left out of its counts, filters and bulk actions. The ticket's **Mirrors** section lists every placement, and **Remove mirror** takes one away without touching the ticket. My Work and search show the ticket once, however many boards it is on.
- **Private channels.** A ticket that belongs to a private channel cannot be copied or moved. Its Mirror cards are shown only to the channel's members.

## 4b. Workflow: States, transitions and rules (project admins)

A project's **Workflow** is its list of States (one board column each) and the transitions between them. Everyone can read it; only a project **Admin** changes it.

- **States.** Choose **Workflow** on the Work tab (or **Open workflow** in the project's settings). **+ Add state** adds one with a name and a meaning (*Not started*, *In progress*, *Done* or *Canceled*); the arrows change the order, and **Make start state** chooses where new tickets begin. A workflow always keeps a not-started and a done state, and a state that still holds tickets cannot be deleted or change its meaning.
- **Transitions.** **Edit transitions and rules** (in the project's settings or the Workflow panel) opens the editor. **Transitions** lists them and **Graph** draws them. **Add transition** creates one from a state (or **Any state**) to another, named after the two states ("Todo → In Progress") until you rename it; open it to set:
  - **Applies to**: the ticket kinds and types it is for;
  - **Who can run it**: a project role, named people, the assignee, the creator or the requester (nothing chosen means anyone who can edit the ticket);
  - **Ask for input**: a reason, a comment or fields that the person fills in when changing the state;
  - **What must hold**: every child finished, no unfinished predecessor, a state the ticket has or has never been in, or a field condition.
- **Transition mode** (under **Mode and rules**). In **Flexible** mode a state with transitions of its own can only move along them and a state without any moves freely; in **Controlled** mode a ticket changes state only along a listed transition. Before you apply, the check lists every state with no way out (the start state and any state that holds tickets); you apply only after confirming that list, and **Add the missing transitions** puts a way on, to Done and to Canceled into the draft. Wherever a state is picked (ticket panel, board, list, bulk change), a state the workflow does not lead to is shown disabled with the reason. The system rules always hold: a task with unfinished subtasks cannot be completed, a ticket under an archived parent cannot be reopened, and unfinished predecessors block a ticket unless waived.
- **Save and apply.** Changes stay yours until you apply them; **Save draft** keeps them for later. **Validate and apply** shows what would go wrong and the effects (for example states that tickets can no longer leave, or Automation rules bound to deleted transitions); confirm with **I have read this** and **Apply**. If someone applied a change first, choose **Keep my changes and continue** or **Load the latest**.
- **Changing a ticket's state.** When several transitions lead to the chosen state, the **Change state** dialog asks for the **Path**, and it asks for what the transition needs. On the board, a drag that needs input or a choice tells you to change the state on the ticket. If the conditions are not met, the dialog says which. A copy that should end in a later state follows the same rules.

## 5. Link tickets and documents

Documents live under **Docs** in the left bar and under a project's **Docs** tab. Choose **New document**, give it a **Title** and write. A new document stays a draft in this browser until you save it, and you choose who can see it when you save. A document made in a project (or under a page shared with a project) starts shared with that project's people; you can choose the whole workspace or invited people instead. A document is saved when you choose **Save**. **Edit** starts where you were reading; **Save** and **Ctrl+S** save and let you keep writing in the same place, **Ctrl+Enter** saves and finishes, and **Finish editing** leaves. If you close or reload the page without saving, your changes stay in this browser and the document tells you so when you open it, with **Continue editing** or **Discard changes**. Each tab keeps its own draft: saving in one tab never removes what another tab has not saved. Editing again continues this tab's draft, or else the newest one a closed tab left, and the page says when more drafts remain or when another tab is editing the page. Others do not see changes before you save. If someone saved first, nothing is overwritten: your text stays, and you see it next to the latest content with who saved it and when. **Re-apply on top of latest** puts your changes on the latest text; where you both changed the same lines, both versions stay in the text between `<<<<<<< My changes` and `>>>>>>> Latest` lines, and the document is saved only after you settle them. **Discard my changes** loads the latest text. **Overwrite…** asks first and keeps the other person's text as a Version before your draft replaces it. **Keep my draft** lets you write on; the next save asks again. There is no live co-editing. **Version history** keeps versions you create, and **Sharing** sets who can open a document: everyone in the workspace, the people of a project, or only the people you invite by name.

A project admin pins documents, tickets and links under **Pins** on the project's Overview, for everyone in the project. **Add a key doc** and **Add a link** open the form for each. The pinned documents are the project's **Key docs** on the Docs home (**Manage key docs** there). Pins are not your personal **Favorites**.

An open document's **More actions** menu holds **Add subpage**, **Move**, **Copy link** and **Delete** (each shown only to someone who may do it), the same actions as the buttons that appear on a row of the list.

The line above an open document names every page it sits under; choose one to open it. In the list, a name cut off by the width shows in full when you point at it, and the pages you opened stay open while the tab is open. When you move a page, the **Place** list shows the pages indented under their parents. On a deep page the pages between the top one and the parent are under **…** in that line.

In a tablet-width window the list of documents (and, under **Teams**, the list of teams) folds into a bar above the page once you open a document, so the page starts near the top. The bar names what is open; choose it to show the list again, and press **Esc** to fold it.

In a document or ticket description, type **@** and search for a person, ticket, or document. Choose a result you can access to insert a reference. See [Write with Markdown](user-guide/markdown.md#open-a-menu-while-typing).

A ticket's panel lists the documents and tickets that mention it under **Referenced by**. A link only opens for people who may open the target; to anyone else it shows as an unavailable item.

## 6. Search

Choose **Search** in the left bar and type words, optionally with filters. The tabs narrow the results to **Messages**, **Tickets**, **Docs**, **Files**, **People**, **Channels & projects** or **Views**; **All** mixes them. You only ever see what you can open.

- Filters are written as `key:value` and combined with the words: `deploy status:done assignee:me`. The keys are `in`, `from`, `assignee`, `project`, `team`, `type`, `status`, `label`, `before`, `after`, `has` and `mentions`; not every key applies to every tab. `status` takes `not-started`, `in-progress`, `done` or `canceled`; dates are `YYYY-MM-DD`. The filter chips under the box cover the common ones. `OR`, `NOT` and grouping are not supported.
- A Korean word can be typed with its particle: `기획서를`, `기획서에서` and `기획서` find the same page. The marked part of a result is the whole word.
- Files are found by their names, not by what is inside them: files sent in chat, attached to Tickets, placed in a Doc page or attached to a Doc comment. A file result opens where the file is (a Doc file opens the page at that file or at its comment), and only a place you can open; a file taken out of a page or a deleted comment is no longer found.
- A message result (and a message in **Later** or the Inbox) opens at that message, however far back it is, and marks it; a reply opens in its thread. Scroll to read around it, or choose **Jump to latest**. A message that was deleted or that you can no longer read says **This message can’t be opened** and shows the latest messages instead.
- If a search finds nothing, the page lists the conditions that applied and offers **Clear all conditions** or **Search everything**.
- If search is down, the page says **Search is not available right now. Everything else keeps working.** and offers **Try again**; finding people, teams, projects and channels still works. A note that a kind of result is **still being indexed** means it will fill in shortly.

## 7. Inbox, Watch and Later

- **Inbox** collects what needs you: mentions, replies, assignments, reminders and invitations. The filters narrow the list; **Mark read**, **Mark unread** and **Mark all read** keep it tidy, and **Unread** shows only what you have not read. A new direct message, or a new reply in a thread you follow, is read in the Inbox as soon as you have read it in the conversation or the thread (one that arrives while you are looking at it comes in already read, without a push notification); a mention, a reply to you and an assignment stay until you open or handle them. A message's row (also in Saved, the DM list, search and a reply's quote) names the people, Tickets and Docs it mentions, where you may see them, and says where it was written: `#channel`, `DM`, or `#channel · Thread`. A conversation you can no longer read (a private channel you left) is neither named nor opened from the row.
- **Watch.** Watching a ticket, a thread or a project (**Watch** / **Watching**) sends its ordinary updates, such as comments and State changes, to your Inbox. Mentions, direct messages, replies and assignments reach you whether you watch or not.
- **Later.** **Save for later** on a message or a ticket puts it on **Saved** > **Later**, where you can **Mark handled** and set **Remind me** for a time you pick. A reminder rings once. Handling an item does not complete a ticket. **Saved** > **Favorites** keeps shortcuts to the projects, tickets, channels, DMs, docs, teams and saved views you star; they do not subscribe you to anything, and they do not join or share anything. A starred channel or DM is also listed under **Favorites** in Chat, a starred doc at the top of the docs tree (a project's own docs in that project), a starred team at the top of Teams, and a starred view first in the views bar. The order and folders are set in **Saved**; moving a shortcut up or down there changes only its own folder (or the top level). **Saved** is also reached from **Open Saved** on Home.
- **Notifications** under **Settings** chooses between **Everything (including updates on what you watch)** and **Only what is addressed to me**, sets **Do Not Disturb** hours and lists muted channels. Push notifications to a browser or phone appear there only when the person who runs the server has turned them on.

## 8a. Automation

Automation rules do routine work for you: when something happens (a ticket changes State, a due date arrives, a schedule fires, or you press a button), the rule checks its conditions and then runs its actions.

- **Where.** Workspace admins open *Settings > Automation*; a Project admin opens the *Automation* card in the Project's settings. Pick a template (assign when a ticket reaches a State, triage new tickets, comment when done, a due-date reminder, start or complete the parent with its subtasks, a weekly status in a channel, an Escalate button, a recurring task every Monday, a notice when a sprint starts, a move to another project or a Mirror on a QA board when a ticket reaches a State) or start from an empty rule. The last two cover two projects, so only a Workspace admin sees and approves them.
- **WHEN / IF / THEN.** WHEN is the trigger, IF the conditions (and optional Else branches), THEN the actions. The sentence above the tabs reads the rule back to you, naming the values and the actions. An empty rule starts with no trigger and no action, and **Activate** waits until it has both. The editor of a project rule has a link back to that project.
- **Parents, mirrors and searches.** An action can work on the ticket's *parent* (the parent must be inside the approved scope), and conditions can read the parent, the subtasks, the Mirror placements and the tickets that match the rule's *search*. A search only finds tickets inside the approved scope that the approver may read; it lists at most 50 and gives `{{search.count}}`, `{{search.list}}` and `{{search.more}}` for messages. *Move to a project* only needs the target project: States, types and labels are matched by name, and if something cannot be matched the step ends as *Mapping needed* and nothing moves.
- **Draft first.** Saving only changes the draft. *Validate* lists what to fix, *Preview* shows what the draft would do for one ticket without changing anything, and *Activate* asks you to confirm the scope you approve.
- **Who acts.** Every change is recorded as *Penfii Automation*, but it runs with the permissions of the person who approved the rule, only inside the approved Projects and channels. If that person loses the authority, the rule stops (Suspended) and an admin must approve it again. Workflow rules, required inputs and the open-subtask and dependency limits still apply.
- **Owner.** The owner answers for the rule and is told when it stops. You pick the owner among the people who may manage the rule: Workspace owners and admins, and for a Project rule also that Project's admins.
- **Safety.** A rule does not react to changes made by automation unless you allow chaining; a rule never triggers itself; at most 120 runs an hour; five failed runs in a row suspend it and notify its owner.
- **History and the run log.** A rule's *History* tab, and the *Run log* on the rule list (every rule you manage), list the runs newest first. Narrow them by result and period (and rule); the filters stay in the address, and Back returns to the same place. A run that did not succeed says why in a sentence (for example that the person a step assigns can no longer open the project) and names each step's action; the code stays beside it for an administrator. A failed run can be retried: it continues from the first step that did not succeed and never repeats a step that did. Finished runs are kept for 365 days (`PENFII_AUTOMATION_RUN_RETENTION_DAYS`); queued and running runs are never removed. A run on a ticket you may not read shows **Private target** instead of its key, and a step that names a ticket or channel you may not read is marked **Private target** with its details hidden. A target that has since gone to the trash keeps its key, marked **In the trash**.
- **Preview.** For a rule that starts on an event you can also give an *example change* (a field and its before and after value); the preview then judges the trigger's own filter and the before/after values as if that change had happened. The ticket is not changed.
- **New rule.** The name can be suggested, the description is optional, and the owner starts as you (recommended); the owner is not the approver, who is recorded when a current administrator confirms the scope on activation.
- **Text of an action.** Actions that write text (comment, channel message, notification, a created ticket's description) have a *Text format*. *Plain text* (the default; rules saved before Markdown are set to it) writes your text and every variable value exactly as shown, line breaks kept. *Markdown* reads only the text you type as Markdown; a variable value (a ticket title, a search list entry) always stays literal. A rule never mentions a person from its text; use the notify action.
- **Manual rules** add a button to the ticket's *More* menu (and to the Project's Automation card).
- **AI agents** use the same rules through the `automation_*` tools; see [mcp-tools.md](mcp-tools.md).

## 8. Language and personal settings

Open **Settings**. Under **My settings**:

| Page | What it is for |
|---|---|
| **Profile** | Your display name, title, time zone, photo and status. Other members see the display name and your local time. |
| **Account and security** | Your e-mail, password, optional **Two-step verification** (an authenticator app; you get ten single-use recovery codes, shown once) and **Signed-in devices** (you can sign out others). |
| **Notifications** | What reaches your Inbox, quiet hours, muted channels, push. |
| **Display** | **Language** (English or 한국어) and **Theme**. They are saved in this browser, not on your account, so set them again on another browser. The first visit follows the browser's language. The log-in page has the same language button. |
| **Connected apps** | AI apps you connected through MCP. **Disconnect** ends an app's access at once. |

Workspace owners and admins also see **Workspace** (members, Teams, **Invitations**, recovery, MCP and the audit log).

## Who can do what

There are two kinds of role. A **workspace role** (**Owner**, **Admin**, **Member**) decides who administers the workspace. A **project role** (**Admin**, **Editor**, **Viewer**) decides what you can do inside a project. The server checks both on every request; a control you cannot use is hidden or read-only, and something you may not see is reported as not found.

In a project's settings, **Role** beside **Add a person** is the role the new person gets; it starts at **Viewer**.

| You want to | You need |
|---|---|
| Invite people, create a project or a Team, see the audit log | Workspace owner or admin (only an owner can invite an admin or owner; a security auditor the workspace names can also read the audit log) |
| Open a project and its tickets, channels and documents | To take part in the project (directly, through a Team with a role, or through a group). A Team linked without a role gives no access: the closed project page says so when it is your Team, and the project's Overview tells its admins until the Team has a role. In **Settings**, removing a person or taking a Team's role away (or unlinking a Team that has one) asks first and says who loses access. A workspace owner or admin is **not** included automatically; ask someone in the project |
| Create and move tickets, edit descriptions | **Editor** or **Admin** in the project. A **Viewer** reads only |
| Copy a ticket, move it to another project or mirror it there | Edit access in the ticket's project, plus: create tickets in the target (copy), edit access in both (move) or in the target (mirror). See [4a](#4a-copy-move-or-mirror-a-ticket) |
| Change States, transitions and the transition mode | Project **Admin**. Everyone in the project reads the workflow |
| Create a channel inside a project | Project **Admin** |
| Create a workspace-wide channel | Workspace owner or admin |
| Read or write in a private channel | To be in it; a channel manager adds people |
| Change a channel's settings or webhooks | The channel's manager, the project's admin for a project channel, or a workspace owner or admin for a public workspace-wide channel. A project admin runs a private channel's people without reading it; only the channel's manager makes a private channel public |
| Send direct messages, search, use the Inbox | Any workspace member |

If you cannot find something you expect, the usual causes are that you do not take part in its project, are not in its private channel, or that search is still indexing. Operators and administrators find more in [Operations](operations.md) and [Known limitations](known-limitations.md).
