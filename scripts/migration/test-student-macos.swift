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

func checkPackage(_ path: String, requireOnScreen: Bool) throws {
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
    guard let app = Bundle(url: bundle), app.bundleIdentifier == identifier,
          let slices = app.executableArchitectures, slices.count == 1 else {
        throw CheckError("Paketda bitta arxitekturali talaba ilovasi kutilgan.")
    }
    let arch = slices[0].intValue
    let names = [Int(CPU_TYPE_ARM64): "arm64", Int(CPU_TYPE_X86_64): "x86_64"]
    guard let archName = names[arch] else { throw CheckError("Ilova arxitekturasi noma’lum.") }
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
            let options: CGWindowListOption = requireOnScreen ? [.optionOnScreenOnly, .excludeDesktopElements] : [.excludeDesktopElements]
            let rows = CGWindowListCopyWindowInfo(options, kCGNullWindowID)
                as? [[String: Any]] ?? []
            for row in rows where row[kCGWindowOwnerPID as String] as? Int32 == student.processIdentifier
                    && row[kCGWindowLayer as String] as? Int == 0 {
                guard let box = row[kCGWindowBounds as String] as? [String: Any],
                      let w = box["Width"] as? Int, let h = box["Height"] as? Int, w > 100, h > 50 else { continue }
                let onScreen = row[kCGWindowIsOnscreen as String] as? Bool ?? false
                if requireOnScreen && !onScreen { continue }
                guard student.executableArchitecture == arch else {
                    throw CheckError("Jarayon arxitekturasi \(student.executableArchitecture), paketda \(arch).")
                }
                let state = onScreen ? "ekranda ko‘rindi" : "ekranda ko‘rinmadi"
                print("PKG ichidagi \(archName) talaba oynasi (\(w) × \(h)) yaratildi, \(state).")
                return
            }
        }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    throw CheckError("Launch Services orqali ochilgan ilovaning Aqua oynasi topilmadi.")
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    guard let path = args.first, args.count == 1 || (args.count == 2 && args[1] == "--window-created") else {
        throw CheckError("Mahalliy PKG yo‘lini va zarur bo‘lsa --window-created parametrini bering.")
    }
    try checkPackage(path, requireOnScreen: args.count == 1)
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
