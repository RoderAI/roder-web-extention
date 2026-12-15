# Roder Flash for Chrome

This Manifest V3 extension connects Chrome 116 or newer to Roder Flash. It
works in the connected Chrome profile, including sites where you are signed in.
Pair only with a Roder instance you trust.

## Set up

1. Run `pnpm install --frozen-lockfile` and `pnpm build`, or extract the release ZIP.
2. Open `chrome://extensions`, enable Developer mode and choose **Load unpacked**.
   Select `dist/` or the extracted folder containing `manifest.json`.
3. In Flash, open `/chrome`, choose **Pair browser**, then **Open pairing page**.
   Check the connected indicator in the Chrome side panel. For manual pairing,
   enter the WebSocket address and token in the extension settings.
4. Choose **List tabs** in Flash to mention a tab in the composer. Alternatively,
   select an existing thread in the Chrome side panel and use **+ Tab**.

## What you can see

Flash groups Chrome calls into an activity card. The last successful image
remains visible while the next action runs. Expand the group for individual
calls, or click the capture to open it. The Chrome side panel also shows actions,
a preview, thread messages, settings and diagnostic output.

Automatic previews are JPEG snapshots, up to 760 pixels on the long edge and
256 KiB encoded. The worker captures the requested active web tab after supported
actions. It skips private tabs and background tabs. A missing preview does not
stop a page action. Disable **Show visible tab previews** to stop automatic
captures. Explicit screenshot requests use PNG and accept a viewport crop in
CSS pixels. Masking sensitive form controls is best effort. Page content can
still include private information.

## Access and controls

New connections default to Control. Site inspection and interaction, input,
and navigation are enabled by default. Enabled browser actions run immediately
without a per-action approval queue. Saved preferences remain in effect.
Use **Sites** to change individual origins, **Observe** for read-only use, or
**Disconnect** to stop the bridge. Evaluation, diagnostic logging and action
recording require separate settings and site permissions.

Chrome may show its own debugging banner. The extension uses tab-specific
debugger sessions for input and screenshots. A debugger already attached by
another client can prevent these actions. Page references belong to a single
document. Take a fresh snapshot after navigation.

The bridge supports tabs and groups, navigation, page and form snapshots,
targeted text reads, highlights, click, type, keyboard chords, scroll, select,
console and network metadata, and action traces. File selection stays in the
browser. Recording stores action metadata, not video. Chat and diagnostic
history use local extension storage. Treat browser content as untrusted data.

## Verification

Run `pnpm test` and `pnpm build`. For browser integration tests run
`pnpm exec playwright install chromium`, then `pnpm test:browser`.
Run `pnpm test:server /absolute/path/to/roder-flash` for an isolated loopback
test of pairing, browser actions, previews, and a thread using the mock model.
The tests use temporary browser profiles. No signed-in browser is required.

## Browser context in 0.4.0

- Use **+ New** to start a thread in an existing workspace. Choose a recent
  thread to load its messages. **Ask Roder Flash** in the page context menu
  opens a draft with the tab ID and any selected text. Sending is separate.
- For video questions, enable captions or open the YouTube transcript first.
  Flash can read the loaded subtitles or visible transcript, up to 16,000
  characters per call.
- Use the paperclip to select a file up to 10 MiB. The latest file is staged
  in memory for ten minutes for a single upload in the current document.
  Switching documents invalidates the reference. A site can start uploading
  immediately when a file is attached. Enable downloads per site in **Sites**.
- To enable history or bookmarks, grant the optional Chrome permission in
  Settings and save. History searches cover seven days. Both searches return
  up to 20 results and omit URL queries and fragments. Results can contain
  private titles or paths. Disable the source to revoke access.

## Page outlines and role targets

With paired Flash, use `chrome_dom_snapshot` to read an indented list of
headings, controls and landmarks. A CSS selector scopes the outline to one
element. For example, `chrome_click` with `{"role":"button","name":"Apply"}`
clicks a unique visible match. Use the same targeting with `chrome_type`,
`chrome_page_text` or `chrome_highlight`. Use a snapshot ref for ambiguous names.
`chrome_wait_for` waits for a role to appear or disappear (up to 10 seconds).

The outline is limited to 140 rows and 16,000 characters plus a truncation
notice. It omits shadow trees, frame contents and field values. The Chromium
test compares two synthetic pages with Playwright's accessibility snapshots.
