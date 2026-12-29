// The hand and the eye of the film: pointer, keys, the windows on screen.
import AppKit
import CoreGraphics

let a = CommandLine.arguments

func post(_ t: CGEventType, _ p: CGPoint) {
  CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
}

func go(_ to: CGPoint, _ seconds: Double) {
  let from = CGEvent(source: nil)!.location
  let steps = max(1, Int(seconds * 100))
  for i in 1...steps {
    let t = Double(i) / Double(steps), e = t * t * (3 - 2 * t)
    post(.mouseMoved, CGPoint(x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e))
    usleep(10_000)
  }
}

switch a[1] {
case "access":
  print("post", CGPreflightPostEventAccess(), "capture", CGPreflightScreenCaptureAccess())
case "screen":
  let s = NSScreen.screens[0]
  print("\(Int(s.frame.width)) \(Int(s.frame.height)) \(s.backingScaleFactor) \(s.maximumFramesPerSecond)")
case "move":
  go(CGPoint(x: Double(a[2])!, y: Double(a[3])!), Double(a[4])!)
case "click":
  let p = CGPoint(x: Double(a[2])!, y: Double(a[3])!)
  go(p, Double(a[4])!)
  usleep(150_000)
  post(.leftMouseDown, p)
  usleep(70_000)
  print(Int(Date().timeIntervalSince1970 * 1000))
  post(.leftMouseUp, p)
case "key":
  for down in [true, false] {
    CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(a[2])!, keyDown: down)?.post(tap: .cghidEventTap)
    usleep(60_000)
  }
  print(Int(Date().timeIntervalSince1970 * 1000))
case "windows":
  let l = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
  for w in l {
    let b = w[kCGWindowBounds as String] as! [String: Double]
    print(w[kCGWindowOwnerName as String] as? String ?? "?", w[kCGWindowNumber as String]!, "layer", w[kCGWindowLayer as String]!,
          "alpha", w[kCGWindowAlpha as String]!, Int(b["X"]!), Int(b["Y"]!), Int(b["Width"]!), Int(b["Height"]!))
  }
default:
  exit(2)
}
