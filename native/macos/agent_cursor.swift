import AppKit
import CoreGraphics
import Foundation

/// Subtle click-through floating cursor indicator shown while Computerly
/// delivers background synthetic pointer events to a target window.
@MainActor
final class AgentCursor {
	static let shared = AgentCursor()

	private var panel: NSPanel?
	private var dotView: AgentCursorView?
	private var currentPoint: CGPoint?
	private var hideWorkItem: DispatchWorkItem?
	private let cursorSize: CGFloat = 28

	private init() {}

	func animate(to cgPoint: CGPoint, above windowId: UInt32) {
		let panel = ensurePanel()
		let appKitPoint = cgToAppKit(cgPoint)
		let half = cursorSize / 2
		let targetOrigin = NSPoint(x: appKitPoint.x - half, y: appKitPoint.y - half)

		if currentPoint == nil {
			panel.setFrameOrigin(targetOrigin)
			panel.alphaValue = 0
		}

		orderPanel(panel, above: windowId)

		NSAnimationContext.runAnimationGroup { context in
			context.duration = currentPoint == nil ? 0.14 : 0.18
			context.timingFunction = CAMediaTimingFunction(name: .easeOut)
			panel.animator().setFrameOrigin(targetOrigin)
			panel.animator().alphaValue = 0.92
		}

		dotView?.pulse()
		currentPoint = cgPoint
		scheduleFadeOut()
	}

	private func ensurePanel() -> NSPanel {
		if let existing = panel {
			return existing
		}
		let rect = NSRect(x: 0, y: 0, width: cursorSize, height: cursorSize)
		let created = NSPanel(
			contentRect: rect,
			styleMask: [.borderless, .nonactivatingPanel],
			backing: .buffered,
			defer: false
		)
		created.isOpaque = false
		created.backgroundColor = .clear
		created.hasShadow = false
		created.ignoresMouseEvents = true
		created.hidesOnDeactivate = false
		created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
		created.level = .floating

		let view = AgentCursorView(frame: rect)
		created.contentView = view
		self.panel = created
		self.dotView = view
		return created
	}

	private func orderPanel(_ panel: NSPanel, above windowId: UInt32) {
		if windowId > 0 {
			panel.order(.above, relativeTo: Int(windowId))
		} else {
			panel.orderFrontRegardless()
		}
	}

	private func cgToAppKit(_ point: CGPoint) -> NSPoint {
		let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
		return NSPoint(x: point.x, y: primaryHeight - point.y)
	}

	private func scheduleFadeOut() {
		hideWorkItem?.cancel()
		let item = DispatchWorkItem { [weak self] in
			guard let self, let panel = self.panel else { return }
			NSAnimationContext.runAnimationGroup({ context in
				context.duration = 0.25
				panel.animator().alphaValue = 0
			}, completionHandler: {
				Task { @MainActor [weak self] in
					guard let self else { return }
					if self.panel?.alphaValue == 0 {
						self.panel?.orderOut(nil)
						self.currentPoint = nil
					}
				}
			})
		}
		hideWorkItem = item
		DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: item)
	}
}

private final class AgentCursorView: NSView {
	private var pulseActive = false

	override var isFlipped: Bool { true }

	func pulse() {
		pulseActive = true
		needsDisplay = true
		DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in
			self?.pulseActive = false
			self?.needsDisplay = true
		}
	}

	override func draw(_ dirtyRect: NSRect) {
		super.draw(dirtyRect)
		let inset: CGFloat = pulseActive ? 2.5 : 4.0
		let ringRect = bounds.insetBy(dx: inset, dy: inset)
		let ringPath = NSBezierPath(ovalIn: ringRect)
		NSColor(calibratedRed: 0.18, green: 0.56, blue: 0.98, alpha: pulseActive ? 0.34 : 0.20).setFill()
		ringPath.fill()
		NSColor(calibratedRed: 0.24, green: 0.64, blue: 1.0, alpha: 0.92).setStroke()
		ringPath.lineWidth = 2.0
		ringPath.stroke()

		let coreSize: CGFloat = 6.0
		let coreRect = NSRect(
			x: bounds.midX - coreSize / 2,
			y: bounds.midY - coreSize / 2,
			width: coreSize,
			height: coreSize
		)
		let corePath = NSBezierPath(ovalIn: coreRect)
		NSColor.white.withAlphaComponent(0.95).setFill()
		corePath.fill()
	}
}
