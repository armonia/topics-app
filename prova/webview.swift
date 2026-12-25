// A WKWebView window (the app's engine) that never activates, stays behind the other
// windows, photographs itself and dies as soon as `mac-libero` stops exiting 0.
//   swiftc webview.swift -o <bin> && <bin> <url> <light|dark> <outDir>
// Exit 75: the person is at the Mac.
import AppKit
import WebKit

let args = CommandLine.arguments
let url = URL(string: args[1])!
let theme = args[2]
let out = args[3]
let projects = ["sito-armonia", "gestionale-magazzino", "app-prenotazioni"]

func macFree() -> Bool {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: NSHomeDirectory() + "/bin/mac-libero")
  p.standardOutput = FileHandle.nullDevice
  p.standardError = FileHandle.nullDevice
  do { try p.run() } catch { return false }
  p.waitUntilExit()
  return p.terminationStatus == 0
}

guard macFree() else { print("BUSY before opening"); exit(75) }
let guardTimer = DispatchSource.makeTimerSource(queue: .global())
guardTimer.schedule(deadline: .now() + 1, repeating: 1)
guardTimer.setEventHandler { if !macFree() { print("BUSY, window closed"); fflush(stdout); exit(75) } }
guardTimer.resume()
// Never outlive a stuck page.
DispatchQueue.global().asyncAfter(deadline: .now() + 120) { print("TIMEOUT"); exit(1) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated], reason: "screenshots")

let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
config.mediaTypesRequiringUserActionForPlayback = .all
config.userContentController.addUserScript(WKUserScript(
  source: "localStorage.setItem('app-settings', JSON.stringify({ tabsPosition: 'side' }))",
  injectionTime: .atDocumentStart, forMainFrameOnly: true))

let size = NSSize(width: 900, height: 392)
let screen = NSScreen.main!.visibleFrame
let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: screen.maxX - size.width, y: screen.minY), size: size),
                      styleMask: [.borderless], backing: .buffered, defer: false)
window.ignoresMouseEvents = true
window.appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
let web = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: config)
// Keep painting while covered by other windows.
let occlusion = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
if web.responds(to: occlusion) {
  typealias Fn = @convention(c) (AnyObject, Selector, Bool) -> Void
  unsafeBitCast(web.method(for: occlusion), to: Fn.self)(web, occlusion, false)
}
// SCALE=2: lay out and composite as on a Retina Mac (the runner's display is 1x).
let scale = CGFloat(Double(ProcessInfo.processInfo.environment["SCALE"] ?? "") ?? 1)
let suffix = scale == 1 ? "" : "-2x"
let override = NSSelectorFromString("_setOverrideDeviceScaleFactor:")
if scale != 1 && web.responds(to: override) {
  typealias Fn = @convention(c) (AnyObject, Selector, CGFloat) -> Void
  unsafeBitCast(web.method(for: override), to: Fn.self)(web, override, scale)
}
window.contentView = web
window.orderBack(nil)
// On a CI runner nobody is at the screen: in front, so it is surely composited.
if ProcessInfo.processInfo.environment["CI"] != nil { window.orderFrontRegardless() }

@MainActor func js(_ body: String) async throws -> String {
  let r = try await web.callAsyncJavaScript(body, arguments: [:], in: nil, contentWorld: .page)
  return r as? String ?? ""
}

@MainActor func shot(_ name: String) async throws {
  try await Task.sleep(nanoseconds: 1_200_000_000)
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  p.arguments = ["-x", "-o", "-l", String(window.windowNumber), "\(out)/webkit-\(name)-\(theme)\(suffix).png"]
  try p.run()
  p.waitUntilExit()
  // A locked or sleeping screen gives screencapture nothing: ask the view for its own picture.
  let conf = WKSnapshotConfiguration()
  conf.afterScreenUpdates = true
  let image = try await web.takeSnapshot(configuration: conf)
  let png = NSBitmapImageRep(data: image.tiffRepresentation!)!.representation(using: .png, properties: [:])!
  try png.write(to: URL(fileURLWithPath: "\(out)/snapshot-\(name)-\(theme)\(suffix).png"))
  let facts = try await js("""
    const g = [];
    for (const e of document.querySelectorAll('[aria-label="Topics sidebar"] *')) {
      for (const pseudo of [null, '::before']) {
        const s = getComputedStyle(e, pseudo);
        const f = s.webkitBackdropFilter || s.backdropFilter || 'none';
        if (!f.startsWith('blur')) continue;
        const r = e.getBoundingClientRect();
        g.push(`${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)} ${pseudo ?? ''} ${f} r${s.borderTopLeftRadius}`);
      }
    }
    return `dpr=${devicePixelRatio} dark=${matchMedia('(prefers-color-scheme: dark)').matches} scrollTop=${document.querySelector('.sidebar-scroll')?.scrollTop} | ${g.join(' | ')}`;
    """)
  print("SHOT \(name) \(theme) screencapture=\(p.terminationStatus) \(facts)")
  fflush(stdout)
}

Task { @MainActor in
  do {
    web.load(URLRequest(url: url))
    try await Task.sleep(nanoseconds: 1_000_000_000)
    while web.isLoading { try await Task.sleep(nanoseconds: 200_000_000) }
    let names = projects.map { "'\($0)'" }.joined(separator: ",")
    _ = try await js("""
      const wait = async (f) => { for (let i = 0; i < 600; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timeout ' + f); };
      await wait(() => document.querySelector('[aria-label="Topics sidebar"]'));
      await new Promise((r) => setTimeout(r, 2000));
      [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Salta')?.click();
      for (const name of [\(names)]) {
        const arrow = await wait(() => document.querySelector(`[data-testid="project-chevron-${name}"]`));
        if (arrow.getAttribute('aria-expanded') !== 'true') arrow.click();
      }
      await new Promise((r) => setTimeout(r, 3000));
      return 'ready';
      """)
    let scroll = "const el = document.querySelector('.sidebar-scroll'); el.scrollTop = "
    _ = try await js(scroll + "0; return 'ok';")
    try await shot("rest")
    _ = try await js(scroll + "79; return 'ok';")
    try await shot("under")
    _ = try await js("const s = document.createElement('style'); s.id = 'px2'; s.textContent = '.sidebar-float-ground { -webkit-backdrop-filter: blur(2px) saturate(1.5) !important; backdrop-filter: blur(2px) saturate(1.5) !important }'; document.head.append(s); return 'ok';")
    try await shot("under2px")
    _ = try await js("document.getElementById('px2').remove(); return 'ok';")
    // Control: a strong blur over plain rows. Sharp here too = the capture draws no backdrop at all.
    _ = try await js("const d = document.createElement('div'); d.id = 'probe'; d.style.cssText = 'position:fixed;left:0;top:150px;width:128px;height:60px;z-index:9999;-webkit-backdrop-filter:blur(12px)'; document.body.append(d); return 'ok';")
    try await shot("control")
    _ = try await js("document.getElementById('probe').remove(); return 'ok';")
    // The translucent window: something colourful behind, as the desktop would be.
    _ = try await js("""
      const s = document.createElement('style');
      s.textContent = 'html.native-frost { background: linear-gradient(160deg, #2f6fed, #d9529b 45%, #f2b134) !important; }';
      document.head.append(s);
      document.documentElement.classList.add('native-frost');
      return 'ok';
      """)
    try await shot("frost")
    exit(0)
  } catch {
    print("ERROR \(error)")
    exit(1)
  }
}
withExtendedLifetime(activity) { app.run() }
