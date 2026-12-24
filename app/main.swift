// Redline as a Mac app: starts the server for a folder, shows its page in a window and stops the server on quitting. Built by app/build.sh.
import AppKit
import WebKit

// not the 4747 of `redline <folder>`, so both can run; fixed, because the page keeps its layout per address
let origin = "http://localhost:4746"
let serverLog = FileManager.default.temporaryDirectory.appendingPathComponent("redline-server.log")

final class App: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler {
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
  let web = WKWebView()
  let recentMenu = NSMenu(title: "Open Recent")
  var titleWatch: NSKeyValueObservation?
  /// the open project
  var folder: String?
  /// the running server; nil once it is told to stop
  var server: Process?
  var afterStop: (() -> Void)?
  // shortcut: one download at a time; of two at once only the later is shown in Finder. Keep a URL per download if that bites
  var downloaded: URL?
  var recent = UserDefaults.standard.stringArray(forKey: "recent") ?? [] {
    didSet { UserDefaults.standard.set(recent, forKey: "recent"); listRecent() }
  }

  func applicationWillFinishLaunching(_ note: Notification) {
    menus()
    listRecent()
    web.uiDelegate = self
    web.configuration.userContentController.add(self, name: "redline")
    web.navigationDelegate = self
    titleWatch = web.observe(\.title) { [window] web, _ in window.title = web.title.flatMap { $0.isEmpty ? nil : $0 } ?? "Redline" }
    window.title = "Redline"
    window.contentView = web
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.center()
    window.setFrameAutosaveName("Redline")
  }

  func applicationDidFinishLaunching(_ note: Notification) {
    // a folder dropped on the icon is opening by now
    if folder != nil { return }
    var isFolder: ObjCBool = false
    if let last = recent.first, FileManager.default.fileExists(atPath: last, isDirectory: &isFolder), isFolder.boolValue { open(last) } else { chooseFolder() }
  }

  func application(_ application: NSApplication, open urls: [URL]) { open(urls[0].path) }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    flushed { NSApp.reply(toApplicationShouldTerminate: true) }
    return .terminateLater
  }
  func applicationWillTerminate(_ note: Notification) { server?.terminate() }

  // MARK: the project and its server

  @objc func chooseFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.message = "Choose the folder of your project"
    panel.prompt = "Open"
    if panel.runModal() == .OK, let url = panel.url { open(url.path) } else if folder == nil { NSApp.terminate(nil) }
  }

  @objc func openRecent(_ item: NSMenuItem) { open(item.representedObject as! String) }

  func listRecent() {
    recentMenu.removeAllItems()
    for path in recent {
      recentMenu.addItem(withTitle: (path as NSString).abbreviatingWithTildeInPath, action: #selector(openRecent(_:)), keyEquivalent: "").representedObject = path
    }
  }

  /// Shows the project in `path`, in place of the one that is open.
  func open(_ path: String) {
    folder = path
    recent = Array(([path] + recent.filter { $0 != path }).prefix(10))
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    flushed { self.stop { self.start() } }
  }

  /// Has the page save what was typed last, then goes on; a page that does not answer within 3 s is not waited for.
  func flushed(then go: @escaping () -> Void) {
    var went = false
    let once = { if !went { went = true; go() } }
    web.callAsyncJavaScript("await globalThis.redlineFlush?.()", in: nil, in: .page) { _ in once() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: once)
  }

  /// Stops the server and goes on once it is gone, when its port is free again.
  func stop(then go: @escaping () -> Void) {
    // still stopping for an earlier change of project: only the later one goes on, or two servers would want the port
    if afterStop != nil { return afterStop = go }
    guard let old = server else { return go() }
    server = nil
    afterStop = go
    old.terminate()
  }

  func start() {
    let process = Process(), out = Pipe()
    process.executableURL = URL(fileURLWithPath: "/bin/zsh")
    // a login shell has the PATH of a terminal: node is found through it, and claude, latexmk and git by the server
    process.arguments = ["-lc", "exec node \"$0\" \"$@\"", Bundle.main.resourcePath! + "/bin/redline.js", folder!, "--port", String(URL(string: origin)!.port!), "--app"]
    // where a version manager looks up which node to take, as in a new terminal
    process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    // the server stops when this end closes: also when the app crashes
    process.standardInput = Pipe()
    process.standardOutput = out
    FileManager.default.createFile(atPath: serverLog.path, contents: nil)
    process.standardError = try? FileHandle(forWritingTo: serverLog)
    out.fileHandleForReading.readabilityHandler = { handle in
      let text = String(decoding: handle.availableData, as: UTF8.self)
      if text.isEmpty { handle.readabilityHandler = nil }
      // the server prints its address once it listens
      else if text.contains(origin) { DispatchQueue.main.async { self.load() } }
    }
    process.terminationHandler = { process in DispatchQueue.main.async { self.ended(process) } }
    server = process
    do { try process.run() } catch { ended(process) }
  }

  /// Loads the page, which first learns the other folders its command menu can offer: ~/… as Open Recent shows them.
  func load() {
    let others = recent.dropFirst().map { ($0 as NSString).abbreviatingWithTildeInPath }
    let scripts = web.configuration.userContentController
    scripts.removeAllUserScripts()
    scripts.addUserScript(WKUserScript(source: "window.redlineRecent = " + String(decoding: try! JSONSerialization.data(withJSONObject: others), as: UTF8.self), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    web.load(URLRequest(url: URL(string: origin + "/")!))
  }

  // the page's command menu asks for what only the app can do
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let ask = message.body as? [String: String] else { return }
    // later, since choosing a folder waits for the user and must not hold up the page's message
    DispatchQueue.main.async { [self] in
      switch (ask["do"], ask["folder"].map { ($0 as NSString).expandingTildeInPath }) {
      case ("fullscreen", _): window.toggleFullScreen(nil)
      case ("open", nil): chooseFolder()
      // only a folder of Open Recent: the page shows documents others wrote, so it does not get to name any folder
      case ("open", let folder?) where recent.contains(folder): open(folder)
      default: break
      }
    }
  }

  func ended(_ process: Process) {
    if process !== server {
      let go = afterStop
      afterStop = nil
      go?()
      return
    }
    // it stopped by itself: node is missing or too old, the folder is gone, the port is taken
    server = nil
    let said = (try? String(contentsOf: serverLog, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let alert = NSAlert()
    alert.messageText = "Redline's server stopped"
    alert.informativeText = said.isEmpty ? "It did not say why." : String(said.prefix(1500))
    alert.addButton(withTitle: "Open Folder…")
    alert.addButton(withTitle: "Quit")
    if alert.runModal() == .alertFirstButtonReturn { chooseFolder() } else { NSApp.terminate(nil) }
  }

  // MARK: what a browser does for the page

  /// A dialog of the page: nil when cancelled, else what was typed into its field, "" without one.
  func ask(_ message: String, cancel: Bool = true, text: String? = nil) -> String? {
    let alert = NSAlert(), field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    if cancel { alert.addButton(withTitle: "Cancel") }
    if let text {
      field.stringValue = text
      alert.accessoryView = field
      alert.window.initialFirstResponder = field
    }
    return alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    _ = ask(message, cancel: false)
    completionHandler()
  }
  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    completionHandler(ask(message) != nil)
  }
  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    completionHandler(ask(prompt, text: defaultText ?? ""))
  }

  /// Opens a link in the browser: only the web and mail, since the link may come from a document someone else wrote.
  func openOutside(_ url: URL?) {
    if let url, ["http", "https", "mailto"].contains(url.scheme) { NSWorkspace.shared.open(url) }
  }

  // a link that wants a new tab
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    openOutside(action.request.url)
    return nil
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if action.shouldPerformDownload { return decisionHandler(.download) }
    // a link that leaves Redline goes to the browser too: this window has no way back
    if action.targetFrame?.isMainFrame == true, action.request.url?.absoluteString.hasPrefix(origin + "/") != true {
      openOutside(action.request.url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
    let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0], name = suggestedFilename as NSString
    var to = downloads.appendingPathComponent(suggestedFilename), count = 1
    // WebKit does not write over a file
    while FileManager.default.fileExists(atPath: to.path) {
      count += 1
      to = downloads.appendingPathComponent("\(name.deletingPathExtension) \(count).\(name.pathExtension)")
    }
    downloaded = to
    completionHandler(to)
  }
  func downloadDidFinish(_ download: WKDownload) { NSWorkspace.shared.activateFileViewerSelecting([downloaded!]) }
  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { _ = ask("Could not save the download: \(error.localizedDescription)", cancel: false) }

  func menus() {
    let bar = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
      let menu = NSMenu(title: title)
      menu.items = items
      bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
      return menu
    }
    func item(_ title: String, _ action: Selector?, _ key: String = "", _ with: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
      item.keyEquivalentModifierMask = with
      return item
    }
    let recentItem = item("Open Recent", nil)
    recentItem.submenu = recentMenu
    _ = add("Redline", [item("About Redline", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(), item("Hide Redline", #selector(NSApplication.hide(_:)), "h"), .separator(), item("Quit Redline", #selector(NSApplication.terminate(_:)), "q")])
    _ = add("File", [item("Open Folder…", #selector(chooseFolder), "o"), recentItem, .separator(), item("Close Window", #selector(NSWindow.performClose(_:)), "w")])
    // without an Edit menu these keys do nothing in the page
    _ = add("Edit", [item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(), item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"), item("Select All", #selector(NSText.selectAll(_:)), "a")])
    NSApp.windowsMenu = add("Window", [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
    NSApp.mainMenu = bar
  }
}

// typed text stays as typed, as in a browser: left alone, WebKit follows the system and turns " into “ and -- into —, which breaks LaTeX
UserDefaults.standard.register(defaults: ["WebAutomaticQuoteSubstitutionEnabled": false, "WebAutomaticDashSubstitutionEnabled": false, "WebAutomaticTextReplacementEnabled": false, "WebAutomaticSpellingCorrectionEnabled": false])

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.run()
