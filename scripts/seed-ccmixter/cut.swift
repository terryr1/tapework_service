// Audio helper for the ccMixter seed script (macOS only, no installs needed).
//
//   cut probe <file>                 prints the length in seconds
//   cut trim <in> <out.caf> <secs>   writes the first <secs> seconds as a
//                                    float CAF (with a short fade-out when
//                                    the cut is before the file's end)
//
// The seed script then encodes the CAF to AAC .m4a with afconvert. Reads
// whatever Core Audio reads: mp3, wav, aiff, flac, m4a.

import AVFoundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: cut probe <file> | cut trim <in> <out.caf> <seconds>") }

guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: args[2])) else { fail("cannot open \(args[2])") }
let format = file.processingFormat
let rate = format.sampleRate

switch args[1] {
case "probe":
    print(rate > 0 ? Double(file.length) / rate : 0)

case "trim":
    guard args.count >= 5, let seconds = Double(args[4]) else { fail("usage: cut trim <in> <out.caf> <seconds>") }
    let channels = Int(format.channelCount)
    guard channels >= 1, channels <= 2 else { fail("unsupported channel count \(channels)") }
    let total = file.length
    let length = min(AVAudioFramePosition(seconds * rate), total)
    guard length > 0 else { fail("empty") }
    let fadeFrames = length < total ? AVAudioFramePosition(1.5 * rate) : 0

    guard let out = try? AVAudioFile(forWriting: URL(fileURLWithPath: args[3]), settings: format.settings,
                                     commonFormat: .pcmFormatFloat32, interleaved: false) else { fail("cannot write \(args[3])") }
    let chunk: AVAudioFrameCount = 32_768
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunk) else { fail("no buffer") }
    var done: AVAudioFramePosition = 0
    while done < length {
        let want = AVAudioFrameCount(min(AVAudioFramePosition(chunk), length - done))
        do { try file.read(into: buffer, frameCount: want) } catch { fail("read: \(error)") }
        let got = Int(buffer.frameLength)
        if got == 0 { break }
        if fadeFrames > 0, let data = buffer.floatChannelData {
            for i in 0..<got {
                let left = length - (done + AVAudioFramePosition(i))
                if left < fadeFrames {
                    let gain = Float(left) / Float(fadeFrames)
                    for c in 0..<channels { data[c][i] *= gain }
                }
            }
        }
        do { try out.write(from: buffer) } catch { fail("write: \(error)") }
        done += AVAudioFramePosition(got)
    }
    print(Double(done) / rate)

default:
    fail("unknown command \(args[1])")
}
