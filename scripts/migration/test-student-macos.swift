import AppKit
import CoreGraphics
import Foundation

struct CheckError: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

func run(_ executable: String, _ arguments: [String]) throws -> Process {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    try process.run()
    return process
}

func checkPackage(_ path: String) throws {
    let files = FileManager.default
    let temp = files.temporaryDirectory.appendingPathComponent("netschool-student-" + UUID().uuidString)
    try files.createDirectory(at: temp, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: temp) }
    let expanded = temp.appendingPathComponent("expanded")
    let unpack = try run("/usr/sbin/pkgutil", ["--expand-full", path, expanded.path])
    unpack.waitUntilExit()
    guard unpack.terminationStatus == 0 else { throw CheckError("PKG ochilmadi.") }

    let bundle = expanded.appendingPathComponent("Payload/NetSchool Student.app").resolvingSymlinksInPath()
    let identifier = "uz.netschool.student.native"
    guard Bundle(url: bundle)?.bundleIdentifier == identifier else { throw CheckError("Talaba ilovasi topilmadi.") }
    let signature = try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle.path])
    signature.waitUntilExit()
    guard signature.terminationStatus == 0 else { throw CheckError("Ilovaning imzosi mos kelmadi.") }

    // -n yangi nusxa ochadi. Faqat vaqtinchalik to‘plamdan ochilgan nusxani kuzatamiz va yopamiz.
    let opener = try run("/usr/bin/open", ["-n", "-g", "-W", bundle.path])
    var student: NSRunningApplication?
    defer {
        if let student, !student.isTerminated {
            kill(student.processIdentifier, SIGTERM)
            let deadline = ProcessInfo.processInfo.systemUptime + 3
            while !student.isTerminated && ProcessInfo.processInfo.systemUptime < deadline {
                RunLoop.current.run(until: Date().addingTimeInterval(0.05))
            }
            if !student.isTerminated { kill(student.processIdentifier, SIGKILL) }
        }
        if opener.isRunning { opener.terminate() }
    }
    let until = ProcessInfo.processInfo.systemUptime + 15
    while opener.isRunning && ProcessInfo.processInfo.systemUptime < until {
        if student == nil {
            student = NSRunningApplication.runningApplications(withBundleIdentifier: identifier).first {
                $0.bundleURL?.resolvingSymlinksInPath().path == bundle.path
            }
        }
        if let student, !student.isTerminated {
            let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] ?? []
            for row in rows where row[kCGWindowOwnerPID as String] as? Int32 == student.processIdentifier
                    && row[kCGWindowLayer as String] as? Int == 0 {
                guard let box = row[kCGWindowBounds as String] as? [String: Any],
                      let w = box["Width"] as? Int, let h = box["Height"] as? Int, w > 100, h > 50 else { continue }
                print("PKG ichidagi talaba ilovasi Aqua oynasini ochdi (\(w) × \(h)).")
                return
            }
        }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    throw CheckError("Launch Services orqali ochilgan ilovaning Aqua oynasi topilmadi.")
}

do {
    guard CommandLine.arguments.count == 2 else { throw CheckError("Sinov uchun mahalliy PKG yo‘lini bering.") }
    try checkPackage(CommandLine.arguments[1])
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
