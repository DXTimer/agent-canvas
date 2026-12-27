import AppKit

/// A monochrome vector version of the Orbit mark, without the app icon's tile.
/// Drawing at the requested resolution keeps the 18-point menu label sharp on Retina displays.
enum OrbitMenuBarIcon {
    static let image = makeImage()

    static func makeImage(size: CGFloat = 18) -> NSImage {
        let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { bounds in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState()
            defer { context.restoreGState() }
            // The original three blades fit inside this square, with a small optical inset.
            context.scaleBy(x: bounds.width / 800, y: bounds.height / 800)
            context.translateBy(x: -240, y: -230)
            context.setFillColor(NSColor.black.cgColor)
            for blade in blades {
                // Open the gaps optically so the blades remain separate at 18 points.
                let center = blade.boundingBoxOfPath
                context.saveGState()
                context.translateBy(x: center.midX, y: center.midY)
                context.scaleBy(x: 0.92, y: 0.92)
                context.translateBy(x: -center.midX, y: -center.midY)
                context.addPath(blade)
                context.fillPath()
                context.restoreGState()
            }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Agent Canvas Host"
        return image
    }

    private static var blades: [CGPath] {
        [leftBlade, rightBlade, lowerBlade]
    }

    private static var leftBlade: CGPath {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: 633, y: 271))
        path.addCurve(to: CGPoint(x: 660, y: 300),
                      control1: CGPoint(x: 652, y: 265), control2: CGPoint(x: 664, y: 274))
        path.addCurve(to: CGPoint(x: 554, y: 605),
                      control1: CGPoint(x: 646, y: 385), control2: CGPoint(x: 601, y: 541))
        path.addCurve(to: CGPoint(x: 358, y: 749),
                      control1: CGPoint(x: 516, y: 659), control2: CGPoint(x: 424, y: 714))
        path.addCurve(to: CGPoint(x: 318, y: 734),
                      control1: CGPoint(x: 337, y: 761), control2: CGPoint(x: 322, y: 752))
        path.addCurve(to: CGPoint(x: 319, y: 516),
                      control1: CGPoint(x: 301, y: 660), control2: CGPoint(x: 306, y: 564))
        path.addCurve(to: CGPoint(x: 613, y: 278),
                      control1: CGPoint(x: 343, y: 423), control2: CGPoint(x: 466, y: 339))
        path.addCurve(to: CGPoint(x: 633, y: 271),
                      control1: CGPoint(x: 620, y: 274), control2: CGPoint(x: 627, y: 272))
        path.closeSubpath()
        return path
    }

    private static var rightBlade: CGPath {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: 704, y: 353))
        path.addCurve(to: CGPoint(x: 668, y: 378),
                      control1: CGPoint(x: 681, y: 344), control2: CGPoint(x: 667, y: 351))
        path.addCurve(to: CGPoint(x: 787, y: 619),
                      control1: CGPoint(x: 652, y: 480), control2: CGPoint(x: 717, y: 557))
        path.addCurve(to: CGPoint(x: 951, y: 810),
                      control1: CGPoint(x: 869, y: 692), control2: CGPoint(x: 914, y: 766))
        path.addCurve(to: CGPoint(x: 987, y: 785),
                      control1: CGPoint(x: 980, y: 849), control2: CGPoint(x: 989, y: 839))
        path.addCurve(to: CGPoint(x: 951, y: 510),
                      control1: CGPoint(x: 985, y: 655), control2: CGPoint(x: 980, y: 563))
        path.addCurve(to: CGPoint(x: 704, y: 353),
                      control1: CGPoint(x: 912, y: 441), control2: CGPoint(x: 794, y: 393))
        path.closeSubpath()
        return path
    }

    private static var lowerBlade: CGPath {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: 314, y: 789))
        path.addCurve(to: CGPoint(x: 616, y: 724),
                      control1: CGPoint(x: 408, y: 774), control2: CGPoint(x: 541, y: 737))
        path.addCurve(to: CGPoint(x: 870, y: 812),
                      control1: CGPoint(x: 692, y: 707), control2: CGPoint(x: 793, y: 752))
        path.addCurve(to: CGPoint(x: 871, y: 862),
                      control1: CGPoint(x: 892, y: 830), control2: CGPoint(x: 888, y: 843))
        path.addCurve(to: CGPoint(x: 677, y: 987),
                      control1: CGPoint(x: 816, y: 921), control2: CGPoint(x: 752, y: 965))
        path.addCurve(to: CGPoint(x: 447, y: 920),
                      control1: CGPoint(x: 596, y: 1010), control2: CGPoint(x: 521, y: 969))
        path.addCurve(to: CGPoint(x: 311, y: 817),
                      control1: CGPoint(x: 397, y: 887), control2: CGPoint(x: 344, y: 847))
        path.addCurve(to: CGPoint(x: 314, y: 789),
                      control1: CGPoint(x: 293, y: 801), control2: CGPoint(x: 291, y: 793))
        path.closeSubpath()
        return path
    }
}
