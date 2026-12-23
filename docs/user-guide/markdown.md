# Write with Markdown

[한국어](markdown.ko.md) · [User guide](../user-guide.md)

Use **Write** to edit Markdown in documents, ticket descriptions, comments, and chat. Open **Preview** to see how the text will look to you after saving. Preview is read-only, and switching back to **Write** restores your draft, cursor, selection, and scroll position. In a document, Preview shows the part you were writing at the height where your cursor was. Use the on-screen button to save, post, or send from Preview.

## Format text

Use the formatting toolbar for headings, bold, italic, strikethrough, quotes, code, links, lists, checklists, and tables. Select text first to apply formatting to it. With no selection, the toolbar inserts Markdown at the cursor and gives you a place to start typing. Open **More** for buttons that did not fit, or use **Show formatting toolbar** if the toolbar is collapsed. Change checklist marks in **Write**.

Press **Ctrl+B** (**Cmd+B** on Mac) for bold, **Ctrl+I** (**Cmd+I**) for italic, and **Ctrl+K** (**Cmd+K**) for a link. If you made a link with nothing selected, type its words and press **Tab** to type the address. Italic is written as `*text*`, which also works inside a Korean word. Bold, italic, and strikethrough also work when the marked words end in a bracket or quote and a Korean, Japanese, or Chinese particle follows, as in `**중요(필수)**입니다`. Short previews in lists and search still show these marks as typed. If you turn bold on with nothing selected and type, press the same shortcut again to step out of the bold text and go on in plain text. To open Quick jump while writing, press **Ctrl+Alt+K** (**Cmd+Option+K**). Use your browser's usual Undo and Redo shortcuts to reverse or reapply an edit.

Cells copied from a spreadsheet are pasted as a table, and text copied from a web page or document keeps its links, headings, lists, bold, code, quotes, and tables, each in its place. A table used only for layout is pasted as its text. To paste the plain text only, press **Ctrl+Shift+V** (**Cmd+Shift+V**). Inside a code block a paste is always plain text.

Mathematical notation (`$…$`, `$$…$$`) is not rendered: it shows as you typed it. An image from another site is not loaded while reading; it shows as a link to open, so that reading a page does not contact that site.

## Open a menu while typing

- **`/` for commands.** Type it at the start of a line or after a space. Search by typing a command in English or Korean, then choose a result to replace the command text with Markdown. Press **Esc** to close the menu and keep the typed slash.
- **`@` for people, tickets, and documents.** Type a person's name, a ticket key, or a few words from a title and choose a result you can access. **Write** and Preview show the current name or title when you have access (for example `[@Minho Park](penfii:user/…)`). Only the kind and id are saved, so a renamed person or title shows its new name. Something you cannot see shows without a name, as `[@]`, `[#]`, or `[doc]`. A backtick in a name shows as an apostrophe (`'`). Selecting a person or opening Preview sends no notification. A new mention notifies the person when you send a chat message or post a document comment, if they can read it. Mentions in ticket descriptions, ticket comments, and document pages do not send notifications.
- **`:` for emoji.** In any editor, type a name such as `smile` and choose a result to insert the emoji. You can also open **Emoji** in the toolbar.

Use **↑** and **↓** to move through suggestions and **Enter** or **Tab** to choose. While composing a character with an input method, finish the composition before choosing or sending.

| Try typing | Then choose the result to insert |
|---|---|
| `/table` or `/table 4x3` | A table. The default is 3 rows by 3 columns |
| `/code js` or `/code plain` | A fenced code block with the chosen language or plain code |
| `/mermaid sequence` | An example Mermaid sequence diagram you can edit |
| `/template` | The Markdown from a document template you can access, where templates are available. Attach any files you need separately |

## Keyboard and line breaks

| Where you are writing | **Enter** in Write | **Ctrl+Enter** or **Cmd+Enter** in Write |
|---|---|---|
| New channel messages, DMs, and thread replies | Sends. **Shift+Enter** adds a line | Sends |
| Documents | Adds a line | Saves and finishes editing. **Ctrl+S** (**Cmd+S**) or **Save** saves and lets you keep writing |
| Ticket descriptions, comments, and edits to existing messages | Adds a line | Saves or posts |

In a new message, **Enter** adds a line inside a fenced code block or in **Multi-line** mode. Inserting a multi-line format, or starting a list at the beginning of a line with `- ` or `1. `, turns this mode on. Choose **Send with Enter** under the editor to return to the usual shortcut. With a suggestion menu open, **Enter** acts on the menu first. In **Preview**, use the on-screen button to save or send.

When **Enter** adds a line, it also continues a bulleted or numbered list, a checklist, or a quote. Press it on an empty item to end the list or quote. In a list, **Tab** indents an item under the text of the item above, and **Shift+Tab** outdents it. A numbered item is renumbered for the list it joins (a new nested list starts at 1). In a table, **Tab** and **Shift+Tab** move between cells; **Tab** in the last cell or **Enter** at the end of the last row adds a row, and **Enter** on an empty last row ends the table. With suggestion menus closed, press **Esc**, then **Tab** to move focus out of the editor. If **Esc** closes the edit form, focus has already left the field.

| Where the text appears | How a single newline appears in Preview and after saving |
|---|---|
| Document bodies, templates, and versions | The text continues in the same paragraph. Press **Shift+Enter** for a visible line break (it ends the line with a backslash, `\`) |
| Ticket descriptions, ticket and document comments, channel messages, DMs, and thread replies | The next line appears on its own line |

Leave a blank line to start a new paragraph in either case.

## Attach files

Where file uploads are available, choose the attachment button, paste a file from the clipboard, or drag it into the writing area. Watch the upload progress. Use **Try again** to retry a failed upload, or cancel or remove it when you no longer need it.

In a document, an uploaded file can appear in the body at the cursor. Its Markdown link is inserted after the upload finishes. A picture, video, or sound goes in as a paragraph of its own, and several files go in the order you chose them. In chat, uploaded files appear as attachments on the message. Wait for uploads to finish before saving or sending. Readers need permission to open the attached file.

A PDF opens in a viewer on the page instead of downloading: choose **Preview** on the attachment, or its name in a Markdown link. The viewer loads only the pages near the one you are reading. Type a page number, use the arrow buttons, or zoom with **Zoom in** and **Zoom out**; **Fit width** is the starting size on a phone and **Fit page** on a larger screen. **Esc** (or **Back** on a phone) closes it and returns you to the attachment. **Download** keeps the original file. If you lose access to the file while it is open, the viewer says so and stops showing it; a password-protected PDF cannot be previewed, but it can be downloaded. Text in a PDF cannot be selected or searched in the viewer yet.

## Edit text with restricted references

**Restricted** in Preview or the saved text means you lack access to the target. In **Write**, leave its placeholder intact to keep the reference while editing the surrounding text. Delete the whole placeholder if you want to remove the reference. The placeholder belongs to that revision of the text, so keep it in the original edit.

If someone saves first and your edit can no longer keep its restricted references, Penfii tells you how many are affected. Choose **Load the latest** to edit the newer text, or **Continue without them** to keep editing your draft. Saving that draft removes the affected references. Continuing never overwrites what the other person saved: you then compare your text with the latest and choose to re-apply, discard or overwrite.
