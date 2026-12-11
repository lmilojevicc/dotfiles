#!/usr/bin/env swift
// @vicinae.schemaVersion 1
// @vicinae.title Night Shift
// @vicinae.mode compact
// @vicinae.packageName Display
// @vicinae.icon .icons/night-shift.png
// @vicinae.description Toggle macOS Night Shift (warm screen) on or off.

// Toggles Night Shift through the private CoreBrightness framework, the same
// API the System Settings slider uses. Run with no argument to toggle, or with
// "on", "off" or "status" when invoked from a terminal. Prints the resulting
// state first, which Vicinae shows as a toast.
import Foundation

let frameworkPath = "/System/Library/PrivateFrameworks/CoreBrightness.framework/CoreBrightness"

typealias SetEnabledFn = @convention(c) (AnyObject, Selector, Bool) -> Bool
typealias GetStatusFn = @convention(c) (AnyObject, Selector, UnsafeMutableRawPointer) -> Bool

// getBlueLightStatus: writes a C struct whose first three fields are one-byte
// BOOLs; the second one is the on/off flag we want.
let enabledOffset = 1
let statusSize = 64

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("night-shift: \(message)\n".utf8))
    exit(1)
}

guard let framework = dlopen(frameworkPath, RTLD_NOW) else {
    fail("cannot load CoreBrightness")
}
guard let objc = dlopen("/usr/lib/libobjc.A.dylib", RTLD_NOW), let msgSend = dlsym(objc, "objc_msgSend") else {
    fail("cannot reach the Objective-C runtime")
}
guard let clientClass = NSClassFromString("CBBlueLightClient") as? NSObject.Type else {
    fail("CBBlueLightClient is not available")
}

let getStatus = unsafeBitCast(msgSend, to: GetStatusFn.self)
let setEnabled = unsafeBitCast(msgSend, to: SetEnabledFn.self)
let client = clientClass.init()

func isEnabled() -> Bool? {
    let status = UnsafeMutableRawPointer.allocate(byteCount: statusSize, alignment: 16)
    defer { status.deallocate() }
    memset(status, 0, statusSize)
    guard getStatus(client, sel_registerName("getBlueLightStatus:"), status) else { return nil }
    return status.load(fromByteOffset: enabledOffset, as: UInt8.self) != 0
}

func apply(_ enabled: Bool) -> Bool {
    setEnabled(client, sel_registerName("setEnabled:"), enabled)
}

// Prints the resulting state. Report it as a toast ("compact" mode) instead of
// an inline subtitle: Vicinae never refreshes an inline subtitle after a run
// (RootItemManager::subtitleChanged has no listeners, and its script directory
// watcher misses changes), so the entry would keep showing the previous state
// until the launcher is reopened.
func report(_ enabled: Bool) -> Never {
    print("Night Shift: \(enabled ? "on" : "off")")
    exit(0)
}

guard let current = isEnabled() else { fail("Night Shift is not supported on this display") }

switch CommandLine.arguments.dropFirst().first {
case nil, "toggle":
    let wanted = !current
    guard apply(wanted), let actual = isEnabled() else { fail("could not change Night Shift") }
    guard actual == wanted else { fail("Night Shift did not change") }
    report(actual)
case "on", "off":
    let wanted = CommandLine.arguments[1] == "on"
    guard apply(wanted), let actual = isEnabled() else { fail("could not change Night Shift") }
    guard actual == wanted else { fail("Night Shift did not change") }
    report(actual)
case "status":
    report(current)
default:
    fail("usage: night-shift [toggle|on|off|status]")
}
