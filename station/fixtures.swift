import AppKit
import CoreImage
import Foundation

let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let rect = NSRect(x: 0, y: 0, width: 1000, height: 600)

func label(_ value: String, y: Double) {
    let attributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.monospacedSystemFont(ofSize: 106, weight: .black),
        .foregroundColor: NSColor.black,
    ]
    let text = NSAttributedString(string: value, attributes: attributes)
    text.draw(at: NSPoint(x: (rect.width - text.size().width) / 2, y: y))
}

func barcode(_ value: String) {
    guard let filter = CIFilter(name: "CIQRCodeGenerator") else { fatalError("Missing QR encoder") }
    filter.setValue(Data(value.utf8), forKey: "inputMessage")
    guard let output = filter.outputImage else { fatalError("Missing QR image") }
    let scaled = output.transformed(by: .init(scaleX: 10, y: 10))
    guard let qr = CIContext().createCGImage(scaled, from: scaled.extent) else { fatalError("QR render failed") }
    NSGraphicsContext.current?.imageInterpolation = .none
    NSImage(cgImage: qr, size: scaled.extent.size).draw(in: NSRect(x: 370, y: 170, width: 260, height: 260))
}

func save(_ filename: String, draw: () -> Void) throws {
    let image = NSImage(size: rect.size)
    image.lockFocus()
    NSColor.white.setFill()
    NSBezierPath(rect: rect).fill()
    draw()
    image.unlockFocus()
    guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
          let data = NSBitmapImageRep(cgImage: cgImage).representation(using: .png, properties: [:]) else {
        fatalError("Label render failed")
    }
    try data.write(to: folder.appendingPathComponent(filename))
}

try save("ocr-a.png") { label("SORT-A", y: 235) }
try save("qr-b.png") { barcode("SORT-B") }
try save("ambiguous.png") {
    label("SORT-A", y: 360)
    label("SORT-B", y: 135)
}
