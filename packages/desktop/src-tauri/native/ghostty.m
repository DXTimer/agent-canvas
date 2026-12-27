// Native macOS terminal. The pinned GhosttyKit owns VT parsing and Metal rendering.
#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#import <IOKit/hidsystem/IOLLEvent.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <ghostty.h>
#include <unistd.h>

@class ACNativeTerminal;
@interface ACGhosttyView : NSView <NSTextInputClient>
@property(nonatomic, assign) ghostty_surface_t surface;
@property(nonatomic, weak) ACNativeTerminal *owner;
@property(nonatomic, strong) NSMutableAttributedString *marked;
@property(nonatomic, strong) NSMutableString *committed;
@property(nonatomic, strong) NSTrackingArea *tracking;
@property(nonatomic, copy) NSArray<NSBezierPath *> *tooltipExclusions;
@property(nonatomic, assign) BOOL accessibilityUpdatePending;
@property(nonatomic, assign) NSUInteger reportedColumns, reportedRows;
@property(nonatomic, assign) BOOL reportedVisible, reportedFocused;
- (void)notifyAccessibleOutput;
- (void)updateGeometry;
- (void)reportGeometry;
@end

@interface ACNativeTerminal : NSObject
@property(nonatomic, assign) ghostty_app_t app;
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic, strong) NSView *webContent;
@property(nonatomic, weak) NSView *webViewport;
@property(nonatomic, strong) ACGhosttyView *view;
@property(nonatomic, strong) NSMutableArray *observers;
@property(nonatomic, copy) NSString *endpoint;
@property(nonatomic, assign) BOOL dark;
@property(nonatomic, assign) float fontSize;
- (void)discardSurface;
- (void)close;
@end

static char ownerKey;
typedef struct { double x, y, width, height, cornerRadius; } ACTerminalExclusion;
NSString *ac_native_terminal_text(void *nswindow);
extern void ac_native_terminal_event(const char *endpoint, const char *action);
extern void ac_native_terminal_geometry(void *nswindow, const char *endpoint, unsigned columns, unsigned rows, bool visible, bool focused);
static void emit(ACNativeTerminal *owner, const char *action) {
    if (owner.endpoint) ac_native_terminal_event(owner.endpoint.UTF8String, action);
}
static ghostty_input_mods_e mods(NSEventModifierFlags flags) {
    unsigned value = 0;
    if (flags & NSEventModifierFlagShift) value |= GHOSTTY_MODS_SHIFT;
    if (flags & NSEventModifierFlagControl) value |= GHOSTTY_MODS_CTRL;
    if (flags & NSEventModifierFlagOption) value |= GHOSTTY_MODS_ALT;
    if (flags & NSEventModifierFlagCommand) value |= GHOSTTY_MODS_SUPER;
    if (flags & NSEventModifierFlagCapsLock) value |= GHOSTTY_MODS_CAPS;
    return (ghostty_input_mods_e)value;
}

static void wakeup(void *userdata) {
    ACNativeTerminal *owner = (__bridge ACNativeTerminal *)userdata;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (owner.app) ghostty_app_tick(owner.app);
    });
}
static bool action(ghostty_app_t app, ghostty_target_s __unused target, ghostty_action_s value) {
    ACNativeTerminal *owner = (__bridge ACNativeTerminal *)ghostty_app_userdata(app);
    switch (value.tag) {
        case GHOSTTY_ACTION_RENDER:
            if (owner.view.surface) { ghostty_surface_draw(owner.view.surface); [owner.view notifyAccessibleOutput]; [owner.view reportGeometry]; }
            return true;
        case GHOSTTY_ACTION_CLOSE_WINDOW: {
            ACGhosttyView *view = owner.view;
            dispatch_async(dispatch_get_main_queue(), ^{ if (owner.view == view && view.surface) { emit(owner, "closed"); [owner discardSurface]; } });
            return true;
        }
        default: return false;
    }
}
static bool readClipboard(void *userdata, ghostty_clipboard_e location, void *state) {
    ACGhosttyView *view = (__bridge ACGhosttyView *)userdata;
    NSString *text = [[NSPasteboard generalPasteboard] stringForType:NSPasteboardTypeString];
    if (!view.surface || !text || location != GHOSTTY_CLIPBOARD_STANDARD) return false;
    // Ghostty asks for confirmation separately for application OSC requests.
    ghostty_surface_complete_clipboard_request(view.surface, text.UTF8String, state, false);
    return true;
}
static void confirmClipboard(void *userdata, const char *__unused text, void *state, ghostty_clipboard_request_e __unused request) {
    // User initiated paste is supported; application clipboard reads
    // are declined. Do not turn OSC 52 into silent clipboard access.
    ACGhosttyView *view = (__bridge ACGhosttyView *)userdata;
    if (view.surface) ghostty_surface_complete_clipboard_request(view.surface, "", state, true);
}
static void writeClipboard(void *__unused userdata, ghostty_clipboard_e location,
                           const ghostty_clipboard_content_s *content, size_t count, bool confirm) {
    if (location != GHOSTTY_CLIPBOARD_STANDARD || confirm) return;
    for (size_t i = 0; i < count; i++) {
        if (!strcmp(content[i].mime, "text/plain")) {
            NSPasteboard *board = [NSPasteboard generalPasteboard];
            [board clearContents];
            [board setString:[NSString stringWithUTF8String:content[i].data] forType:NSPasteboardTypeString];
            return;
        }
    }
}
static void closeSurface(void *userdata, bool __unused alive) {
    ACGhosttyView *view = (__bridge ACGhosttyView *)userdata;
    ACNativeTerminal *owner = view.owner;
    dispatch_async(dispatch_get_main_queue(), ^{
        // A queued exit from a discarded viewer must not close its replacement.
        if (owner.view == view && view.surface) { emit(owner, "closed"); [owner discardSurface]; }
    });
}

@implementation ACGhosttyView
- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) self.marked = [NSMutableAttributedString new];
    return self;
}
- (void)notifyAccessibleOutput {
    if (self.accessibilityUpdatePending) return;
    self.accessibilityUpdatePending = YES;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 4), dispatch_get_main_queue(), ^{
        self.accessibilityUpdatePending = NO;
        if (self.surface) NSAccessibilityPostNotification(self, NSAccessibilityValueChangedNotification);
    });
}
- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstResponder { return YES; }
- (NSView *)hitTest:(NSPoint)point {
    NSPoint local = [self convertPoint:point fromView:self.superview];
    for (NSBezierPath *hole in self.tooltipExclusions)
        if ([hole containsPoint:local]) return nil;
    return [super hitTest:point];
}
- (BOOL)isAccessibilityElement { return !self.hidden && self.surface != NULL; }
- (NSString *)accessibilityRole { return NSAccessibilityTextAreaRole; }
- (NSString *)accessibilityLabel { return @"Native Ghostty terminal"; }
- (id)accessibilityValue { return ac_native_terminal_text((__bridge void *)self.window) ?: @""; }
- (BOOL)becomeFirstResponder {
    if (self.surface) ghostty_surface_set_focus(self.surface, true);
    emit(self.owner, "focus");
    __weak ACGhosttyView *view = self;
    dispatch_async(dispatch_get_main_queue(), ^{ [view reportGeometry]; });
    return YES;
}
- (BOOL)resignFirstResponder {
    if (self.surface) ghostty_surface_set_focus(self.surface, false);
    __weak ACGhosttyView *view = self;
    dispatch_async(dispatch_get_main_queue(), ^{ [view reportGeometry]; });
    return YES;
}
- (void)reportGeometry {
    if (!self.surface || self.owner.view != self || !self.owner.endpoint) return;
    ghostty_surface_size_s size = ghostty_surface_size(self.surface);
    if (size.columns < 2 || size.rows < 1) return;
    BOOL visible = !self.hidden && (self.window.occlusionState & NSWindowOcclusionStateVisible) != 0;
    BOOL focused = visible && self.window.isKeyWindow && self.window.firstResponder == self;
    if (self.reportedColumns == size.columns && self.reportedRows == size.rows &&
        self.reportedVisible == visible && self.reportedFocused == focused) return;
    self.reportedColumns = size.columns; self.reportedRows = size.rows;
    self.reportedVisible = visible; self.reportedFocused = focused;
    ac_native_terminal_geometry((__bridge void *)self.window, self.owner.endpoint.UTF8String, size.columns, size.rows, visible, focused);
}
- (void)updateGeometry {
    if (!self.surface || !self.window) return;
    NSSize pixels = [self convertSizeToBacking:self.bounds.size];
    CGFloat scale = self.window.backingScaleFactor;
    ghostty_surface_set_content_scale(self.surface, scale, scale);
    ghostty_surface_set_size(self.surface, MAX(1, pixels.width), MAX(1, pixels.height));
    ghostty_surface_set_display_id(self.surface, [self.window.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue]);
    [self reportGeometry];
}
- (void)setFrameSize:(NSSize)size { [super setFrameSize:size]; [self updateGeometry]; }
- (void)viewDidChangeBackingProperties { [super viewDidChangeBackingProperties]; [self updateGeometry]; }
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.tracking) [self removeTrackingArea:self.tracking];
    self.tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseMoved | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect
        owner:self userInfo:nil];
    [self addTrackingArea:self.tracking];
}
- (BOOL)sendKey:(NSEvent *)event action:(ghostty_input_action_e)action text:(NSString *)text composing:(BOOL)composing {
    if (!self.surface) return NO;
    NSString *plain = [event charactersByApplyingModifiers:0];
    // Control text is encoded from the physical key/modifiers by Ghostty.
    // Passing AppKit's raw control character overrides that encoding.
    BOOL printable = text.length && [text characterAtIndex:0] >= 0x20;
    ghostty_input_key_s key = {
        .action = action, .mods = mods(event.modifierFlags), .keycode = event.keyCode,
        .text = printable ? text.UTF8String : NULL,
        .unshifted_codepoint = plain.length ? [plain characterAtIndex:0] : 0,
        .composing = composing,
    };
    return ghostty_surface_key(self.surface, key);
}
- (void)copy:(id)sender {
    if (self.surface) ghostty_surface_binding_action(self.surface, "copy_to_clipboard", strlen("copy_to_clipboard"));
}
- (void)paste:(id)sender {
    if (self.surface) ghostty_surface_binding_action(self.surface, "paste_from_clipboard", strlen("paste_from_clipboard"));
}
- (void)selectAll:(id)sender {
    if (self.surface) ghostty_surface_binding_action(self.surface, "select_all", strlen("select_all"));
}
- (BOOL)handleWorkspaceKey:(NSEvent *)event {
    NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    BOOL command = (flags & NSEventModifierFlagCommand) != 0;
    BOOL control = (flags & NSEventModifierFlagControl) != 0;
    BOOL option = (flags & NSEventModifierFlagOption) != 0;
    BOOL shift = (flags & NSEventModifierFlagShift) != 0;
    if (!command && !control && !option && ((event.keyCode == 53 && shift) || event.keyCode == 97)) {
        [self.window makeFirstResponder:self.owner.webViewport];
        emit(self.owner, "session-list");
        return YES;
    }
    NSString *key = event.charactersIgnoringModifiers;
    if ((command || control) && !option) {
        const char *action = [@[@"=", @"+"] containsObject:key] ? "zoom-in" :
            [@[@"-", @"_"] containsObject:key] ? "zoom-out" : [key isEqualToString:@"0"] ? "zoom-reset" : NULL;
        if (action) { emit(self.owner, action); return YES; }
    }
    return NO;
}
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    if (self.window.firstResponder != self) return [super performKeyEquivalent:event];
    if ([self handleWorkspaceKey:event]) return YES;
    // App commands belong to Tauri's menu, even while the terminal has focus.
    if ((event.modifierFlags & NSEventModifierFlagCommand) &&
        [@[@"k", @"n", @",", @"r", @"q", @"w"] containsObject:event.charactersIgnoringModifiers.lowercaseString]) return NO;
    if (event.modifierFlags & NSEventModifierFlagCommand)
        return [self sendKey:event action:GHOSTTY_ACTION_PRESS text:event.characters composing:self.hasMarkedText];
    return [super performKeyEquivalent:event];
}
- (void)keyDown:(NSEvent *)event {
    if ([self handleWorkspaceKey:event]) return;
    NSEventModifierFlags flags = event.modifierFlags;
    BOOL markedBefore = self.hasMarkedText;
    if (!markedBefore && event.keyCode == kVK_Return && (flags & NSEventModifierFlagShift) &&
        !(flags & (NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagCommand))) {
        // This is keyboard input, not a paste. The text API sanitizes ESC and
        // applies bracketed-paste wrappers, leaving "[13;2u" in the composer.
        // The CSI action writes the complete sequence directly to the PTY.
        const char *action = "csi:13;2u";
        if (self.surface) ghostty_surface_binding_action(self.surface, action, strlen(action));
        return;
    }
    self.committed = [NSMutableString new];
    if (markedBefore || !(flags & (NSEventModifierFlagControl | NSEventModifierFlagCommand)))
        [self interpretKeyEvents:@[event]];
    BOOL composing = markedBefore || self.hasMarkedText;
    if (markedBefore && self.committed.length) {
        // IME commits are text, independent of the key/modifiers that confirmed
        // them. Control characters consumed while composing must not reach the PTY.
        BOOL control = self.committed.length == 1 &&
            ([self.committed characterAtIndex:0] < 0x20 || [self.committed characterAtIndex:0] == 0x7f);
        if (!control && self.surface) {
            ghostty_input_key_s committed = {
                .action = event.isARepeat ? GHOSTTY_ACTION_REPEAT : GHOSTTY_ACTION_PRESS,
                .keycode = 0, .mods = GHOSTTY_MODS_NONE,
                .text = self.committed.UTF8String, .composing = false,
            };
            ghostty_surface_key(self.surface, committed);
        }
        // Navigation keys can commit text and still move the terminal cursor.
        BOOL replay = event.keyCode == kVK_UpArrow || event.keyCode == kVK_DownArrow ||
            event.keyCode == kVK_RightArrow || (event.keyCode == kVK_LeftArrow &&
                (flags & (NSEventModifierFlagShift | NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagCommand)));
        if (!control && replay)
            [self sendKey:event action:event.isARepeat ? GHOSTTY_ACTION_REPEAT : GHOSTTY_ACTION_PRESS text:nil composing:NO];
        self.committed = nil;
        return;
    }
    NSString *text = self.committed.length ? self.committed : event.characters;
    [self sendKey:event action:event.isARepeat ? GHOSTTY_ACTION_REPEAT : GHOSTTY_ACTION_PRESS
        text:composing ? nil : text composing:composing];
    self.committed = nil;
}
- (void)keyUp:(NSEvent *)event { [self sendKey:event action:GHOSTTY_ACTION_RELEASE text:nil composing:self.hasMarkedText]; }
- (void)flagsChanged:(NSEvent *)event {
    // AppKit forbids characters/charactersIgnoringModifiers on flagsChanged.
    // Modifier-only events must not go through the text-bearing key helper.
    if (!self.surface || self.hasMarkedText) return;
    NSEventModifierFlags modifier, side;
    switch (event.keyCode) {
        case kVK_Shift: modifier = NSEventModifierFlagShift; side = NX_DEVICELSHIFTKEYMASK; break;
        case kVK_RightShift: modifier = NSEventModifierFlagShift; side = NX_DEVICERSHIFTKEYMASK; break;
        case kVK_Control: modifier = NSEventModifierFlagControl; side = NX_DEVICELCTLKEYMASK; break;
        case kVK_RightControl: modifier = NSEventModifierFlagControl; side = NX_DEVICERCTLKEYMASK; break;
        case kVK_Option: modifier = NSEventModifierFlagOption; side = NX_DEVICELALTKEYMASK; break;
        case kVK_RightOption: modifier = NSEventModifierFlagOption; side = NX_DEVICERALTKEYMASK; break;
        case kVK_Command: modifier = NSEventModifierFlagCommand; side = NX_DEVICELCMDKEYMASK; break;
        case kVK_RightCommand: modifier = NSEventModifierFlagCommand; side = NX_DEVICERCMDKEYMASK; break;
        case kVK_CapsLock: modifier = NSEventModifierFlagCapsLock; side = modifier; break;
        default: return;
    }
    BOOL pressed = (event.modifierFlags & modifier) && (event.modifierFlags & side);
    ghostty_input_key_s key = { .action = pressed ? GHOSTTY_ACTION_PRESS : GHOSTTY_ACTION_RELEASE,
        .mods = mods(event.modifierFlags), .keycode = event.keyCode };
    ghostty_surface_key(self.surface, key);
}
- (void)moveMouse:(NSEvent *)event {
    NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
    if (self.surface) ghostty_surface_mouse_pos(self.surface, point.x, point.y, mods(event.modifierFlags));
}
- (void)mouseMoved:(NSEvent *)event { [self moveMouse:event]; }
- (void)mouseDragged:(NSEvent *)event { [self moveMouse:event]; }
- (void)sendMouse:(NSEvent *)event action:(ghostty_input_mouse_state_e)action {
    if (action == GHOSTTY_MOUSE_PRESS) [self.window makeFirstResponder:self];
    [self moveMouse:event];
    ghostty_input_mouse_button_e button = event.buttonNumber == 0 ? GHOSTTY_MOUSE_LEFT :
        event.buttonNumber == 1 ? GHOSTTY_MOUSE_RIGHT : event.buttonNumber == 2 ? GHOSTTY_MOUSE_MIDDLE :
        event.buttonNumber <= 10 ? (ghostty_input_mouse_button_e)(GHOSTTY_MOUSE_FOUR + event.buttonNumber - 3) : GHOSTTY_MOUSE_UNKNOWN;
    if (self.surface) ghostty_surface_mouse_button(self.surface, action, button, mods(event.modifierFlags));
}
- (void)mouseDown:(NSEvent *)event { [self sendMouse:event action:GHOSTTY_MOUSE_PRESS]; }
- (void)mouseUp:(NSEvent *)event { [self sendMouse:event action:GHOSTTY_MOUSE_RELEASE]; }
- (void)rightMouseDown:(NSEvent *)event { [self sendMouse:event action:GHOSTTY_MOUSE_PRESS]; }
- (void)rightMouseUp:(NSEvent *)event { [self sendMouse:event action:GHOSTTY_MOUSE_RELEASE]; }
- (void)otherMouseDown:(NSEvent *)event { [self sendMouse:event action:GHOSTTY_MOUSE_PRESS]; }
- (void)otherMouseUp:(NSEvent *)event { [self sendMouse:event action:GHOSTTY_MOUSE_RELEASE]; }
- (void)rightMouseDragged:(NSEvent *)event { [self moveMouse:event]; }
- (void)otherMouseDragged:(NSEvent *)event { [self moveMouse:event]; }
- (void)scrollWheel:(NSEvent *)event {
    ghostty_input_mouse_momentum_e momentum = GHOSTTY_MOUSE_MOMENTUM_NONE;
    switch (event.momentumPhase) {
        case NSEventPhaseBegan: momentum = GHOSTTY_MOUSE_MOMENTUM_BEGAN; break;
        case NSEventPhaseStationary: momentum = GHOSTTY_MOUSE_MOMENTUM_STATIONARY; break;
        case NSEventPhaseChanged: momentum = GHOSTTY_MOUSE_MOMENTUM_CHANGED; break;
        case NSEventPhaseEnded: momentum = GHOSTTY_MOUSE_MOMENTUM_ENDED; break;
        case NSEventPhaseCancelled: momentum = GHOSTTY_MOUSE_MOMENTUM_CANCELLED; break;
        case NSEventPhaseMayBegin: momentum = GHOSTTY_MOUSE_MOMENTUM_MAY_BEGIN; break;
        default: break;
    }
    if (self.surface) ghostty_surface_mouse_scroll(self.surface,
        event.scrollingDeltaX * (event.hasPreciseScrollingDeltas ? 2 : 1),
        event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 2 : 1),
        (event.hasPreciseScrollingDeltas ? 1 : 0) | (momentum << 1));
}
- (BOOL)hasMarkedText { return self.marked.length > 0; }
- (NSRange)markedRange { return self.hasMarkedText ? NSMakeRange(0, self.marked.length) : NSMakeRange(NSNotFound, 0); }
- (NSRange)selectedRange { return NSMakeRange(NSNotFound, 0); }
- (NSArray *)validAttributesForMarkedText { return @[]; }
- (void)setMarkedText:(id)value selectedRange:(NSRange)selected replacementRange:(NSRange)replacement {
    NSString *text = [value isKindOfClass:[NSAttributedString class]] ? [value string] : value;
    self.marked = [[NSMutableAttributedString alloc] initWithString:text];
    if (self.surface) ghostty_surface_preedit(self.surface, text.UTF8String, [text lengthOfBytesUsingEncoding:NSUTF8StringEncoding]);
}
- (void)unmarkText {
    [self.marked.mutableString setString:@""];
    if (self.surface) ghostty_surface_preedit(self.surface, NULL, 0);
}
- (void)insertText:(id)value replacementRange:(NSRange)replacement {
    NSString *text = [value isKindOfClass:[NSAttributedString class]] ? [value string] : value;
    [self unmarkText];
    if (self.committed) [self.committed appendString:text];
    else if (self.surface && text.length) {
        // Candidate selection and dictation can commit outside a key event.
        // Match keyDown's IME commit path: plain UTF-8, no paste wrappers or
        // control-text callbacks that could submit/delete preceding input.
        BOOL control = text.length == 1 &&
            ([text characterAtIndex:0] < 0x20 || [text characterAtIndex:0] == 0x7f);
        if (control) return;
        ghostty_input_key_s committed = {
            .action = GHOSTTY_ACTION_PRESS, .keycode = 0, .mods = GHOSTTY_MODS_NONE,
            .text = text.UTF8String, .composing = false,
        };
        ghostty_surface_key(self.surface, committed);
    }
}
- (void)doCommandBySelector:(SEL)selector { /* The original key goes through Ghostty. */ }
- (NSAttributedString *)attributedSubstringForProposedRange:(NSRange)range actualRange:(NSRangePointer)actual { return nil; }
- (NSUInteger)characterIndexForPoint:(NSPoint)point { return NSNotFound; }
- (NSRect)firstRectForCharacterRange:(NSRange)range actualRange:(NSRangePointer)actual {
    double x = 0, y = 0, w = 1, h = 1;
    if (self.surface) ghostty_surface_ime_point(self.surface, &x, &y, &w, &h);
    return [self.window convertRectToScreen:[self convertRect:NSMakeRect(x, y, w, h) toView:nil]];
}
@end

@implementation ACNativeTerminal
- (void)discardSurface {
    ACGhosttyView *view = self.view;
    view.hidden = YES;
    [view reportGeometry];
    if (self.window.firstResponder == view) [self.window makeFirstResponder:self.webViewport];
    ghostty_surface_t surface = view.surface;
    view.surface = NULL;
    self.view = nil;
    [view removeFromSuperview];
    if (surface) ghostty_surface_free(surface);
}
- (void)close {
    if (!self.app) return;
    for (id observer in self.observers) [[NSNotificationCenter defaultCenter] removeObserver:observer];
    [self.observers removeAllObjects];
    [self discardSurface];
    ghostty_app_free(self.app);
    self.app = NULL;
    objc_setAssociatedObject(self.window, &ownerKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}
@end

static ghostty_config_t appearanceConfig(bool dark, float fontSize) {
    // Load only application-owned values. Never load Ghostty user commands,
    // config files or keybindings that can spawn a replacement agent process.
    NSString *contents = [NSString stringWithFormat:@"font-size = %.2f\nbackground = %@\nforeground = %@\ncursor-color = %@\nselection-background = %@\nminimum-contrast = 4.5\nshell-integration = none\nkeybind = clear\nkeybind = super+c=copy_to_clipboard\nkeybind = super+v=paste_from_clipboard\nkeybind = super+a=select_all\n",
        fontSize, dark ? @"0a0a0a" : @"fcfcfc", dark ? @"f5f5f5" : @"27272a",
        dark ? @"b4cbff" : @"26384e", dark ? @"b4cbff" : @"253f63"];
    NSString *template = [NSTemporaryDirectory() stringByAppendingPathComponent:@"agent-canvas-ghostty-XXXXXX"];
    char *path = strdup(template.fileSystemRepresentation);
    int fd = mkstemp(path);
    if (fd < 0) { free(path); return NULL; }
    NSData *data = [contents dataUsingEncoding:NSUTF8StringEncoding];
    ssize_t written = write(fd, data.bytes, data.length);
    close(fd);
    ghostty_config_t config = ghostty_config_new();
    if (written != (ssize_t)data.length) { ghostty_config_free(config); config = NULL; }
    else {
        ghostty_config_load_file(config, path);
        ghostty_config_finalize(config);
        if (ghostty_config_diagnostics_count(config)) { ghostty_config_free(config); config = NULL; }
    }
    unlink(path);
    free(path);
    return config;
}

static NSString *quote(NSString *value) {
    return [NSString stringWithFormat:@"'%@'", [value stringByReplacingOccurrencesOfString:@"'" withString:@"'\\''"]];
}

static NSView *findWebViewport(NSView *view) {
    if ([view isKindOfClass:NSClassFromString(@"WKWebView")]) return view;
    for (NSView *child in view.subviews) {
        NSView *match = findWebViewport(child);
        if (match) return match;
    }
    return nil;
}

// Main-thread only. Attach creates a viewer, never a new agent/session. Closing
// this pane terminates its attach client; the rmux-managed agent stays alive.
bool ac_native_terminal_open(void *nswindow, const char *rmux, const char *session, bool dark, float fontSize) {
    NSCAssert([NSThread isMainThread], @"Ghostty must be embedded on the main thread");
    static dispatch_once_t once;
    static bool initialized;
    dispatch_once(&once, ^{
        char *argv[] = { "agent-canvas-native-terminal", NULL };
        initialized = ghostty_init(1, argv) == GHOSTTY_SUCCESS;
    });
    if (!initialized) return false;
    NSWindow *window = (__bridge NSWindow *)nswindow;
    ACNativeTerminal *owner = objc_getAssociatedObject(window, &ownerKey);
    ghostty_config_t config = appearanceConfig(dark, fontSize);
    if (!config) return false;
    if (!owner) {
        owner = [ACNativeTerminal new];
        owner.window = window;
        owner.webContent = window.contentView;
        owner.webViewport = findWebViewport(window.contentView);
        if (!owner.webViewport) { ghostty_config_free(config); return false; }
        owner.observers = [NSMutableArray new];
        ghostty_runtime_config_s runtime = {
            .userdata = (__bridge void *)owner, .wakeup_cb = wakeup, .action_cb = action,
            .read_clipboard_cb = readClipboard, .confirm_read_clipboard_cb = confirmClipboard,
            .write_clipboard_cb = writeClipboard, .close_surface_cb = closeSurface,
        };
        owner.app = ghostty_app_new(&runtime, config);
        if (!owner.app) { ghostty_config_free(config); return false; }
        objc_setAssociatedObject(window, &ownerKey, owner, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        __weak ACNativeTerminal *weakOwner = owner;
        for (NSNotificationName name in @[NSWindowDidBecomeKeyNotification, NSWindowDidResignKeyNotification,
            NSWindowDidChangeOcclusionStateNotification, NSWindowWillCloseNotification]) {
            id observer = [[NSNotificationCenter defaultCenter] addObserverForName:name object:window queue:nil usingBlock:^(NSNotification *note) {
                ACNativeTerminal *current = weakOwner;
                if (!current.app) return;
                if ([note.name isEqual:NSWindowWillCloseNotification]) { [current close]; return; }
                bool focused = current.window.isKeyWindow;
                ghostty_app_set_focus(current.app, focused);
                if (current.view.surface) {
                    ghostty_surface_set_focus(current.view.surface, focused && current.window.firstResponder == current.view);
                    ghostty_surface_set_occlusion(current.view.surface, !current.view.hidden && (current.window.occlusionState & NSWindowOcclusionStateVisible) != 0);
                    [current.view reportGeometry];
                }
            }];
            [owner.observers addObject:observer];
        }
    } else {
        [owner discardSurface];
        ghostty_app_update_config(owner.app, config);
    }
    owner.dark = dark;
    owner.fontSize = fontSize;
    ghostty_config_free(config);
    ghostty_app_set_color_scheme(owner.app, dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT);
    owner.view = [[ACGhosttyView alloc] initWithFrame:window.contentView.bounds];
    owner.view.owner = owner;
    owner.view.hidden = YES;
    owner.view.wantsLayer = YES;
    owner.view.layer.masksToBounds = YES;
    [owner.webContent addSubview:owner.view positioned:NSWindowAbove relativeTo:nil];
    NSString *endpoint = [NSString stringWithUTF8String:session];
    owner.endpoint = endpoint;
    NSString *command = [NSString stringWithFormat:@"%@ -L %@ attach-session -f ignore-size -t %@",
        quote([NSString stringWithUTF8String:rmux]), quote(endpoint), quote(endpoint)];
    ghostty_surface_config_s surface = ghostty_surface_config_new();
    surface.platform_tag = GHOSTTY_PLATFORM_MACOS;
    surface.platform.macos.nsview = (__bridge void *)owner.view;
    surface.userdata = (__bridge void *)owner.view;
    surface.scale_factor = window.backingScaleFactor;
    surface.command = command.UTF8String;
    owner.view.surface = ghostty_surface_new(owner.app, &surface);
    if (!owner.view.surface) { [owner discardSurface]; return false; }
    ghostty_surface_set_color_scheme(owner.view.surface, dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT);
    [owner.view updateGeometry];
    ghostty_app_set_focus(owner.app, window.isKeyWindow);
    return true;
}

// CSS viewport units are mapped to AppKit points, then converted through the
// real WKWebView. This also handles window scale and WebKit page zoom.
bool ac_native_terminal_layout(void *nswindow, const char *rmux, const char *session,
    double x, double y, double width, double height,
    double viewportWidth, double viewportHeight, bool visible, bool focus,
    const ACTerminalExclusion *exclusions, size_t exclusionCount, bool dark, float fontSize, bool release) {
    NSCAssert([NSThread isMainThread], @"Native layout must run on the main thread");
    NSWindow *window = (__bridge NSWindow *)nswindow;
    ACNativeTerminal *owner = objc_getAssociatedObject(window, &ownerKey);
    if (!visible) {
        // Ignore cleanup from an older React pane after a newer session owns the view.
        if (![owner.endpoint isEqualToString:[NSString stringWithUTF8String:session]]) return true;
        if (release) { [owner discardSurface]; return true; }
        owner.view.hidden = YES;
        if (owner.view.surface) ghostty_surface_set_occlusion(owner.view.surface, false);
        if (owner && window.firstResponder == owner.view) [window makeFirstResponder:owner.webViewport];
        [owner.view reportGeometry];
        return true;
    }
    if (!owner.view.surface || ![owner.endpoint isEqualToString:[NSString stringWithUTF8String:session]]) {
        if (!ac_native_terminal_open(nswindow, rmux, session, dark, fontSize)) return false;
        owner = objc_getAssociatedObject(window, &ownerKey);
    }
    if (owner.dark != dark || owner.fontSize != fontSize) {
        ghostty_config_t config = appearanceConfig(dark, fontSize);
        if (!config) return false;
        ghostty_app_update_config(owner.app, config);
        ghostty_config_free(config);
        owner.dark = dark;
        owner.fontSize = fontSize;
        ghostty_app_set_color_scheme(owner.app, dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT);
        ghostty_surface_set_color_scheme(owner.view.surface, dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT);
    }
    NSView *web = owner.webViewport;
    double sx = web.bounds.size.width / viewportWidth;
    double sy = web.bounds.size.height / viewportHeight;
    NSRect rect = NSMakeRect(x * sx, web.isFlipped ? y * sy :
        web.bounds.size.height - (y + height) * sy, width * sx, height * sy);
    rect = [web convertRect:rect toView:owner.webContent];
    rect = NSIntersectionRect(rect, owner.webContent.bounds);
    if (NSIsEmptyRect(rect)) return false;
    BOOL geometryChanged = !NSEqualRects(owner.view.frame, rect);
    if (geometryChanged) owner.view.frame = rect;
    owner.view.hidden = NO;
    if (geometryChanged) [owner.view updateGeometry];
    // A native layer is above WebKit's compositor. Punch out only tooltip
    // rounded footprints, without hiding/resizing the surface or releasing focus.
    // Chain masks so overlapping hints stay transparent without merging away corners.
    NSMutableArray<NSBezierPath *> *hitExclusions = [NSMutableArray new];
    CAShapeLayer *mask = nil, *lastMask = nil;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    for (size_t i = 0; i < exclusionCount; i++) {
        ACTerminalExclusion e = exclusions[i];
        NSRect hole = NSMakeRect(e.x * sx, web.isFlipped ? e.y * sy :
            web.bounds.size.height - (e.y + e.height) * sy, e.width * sx, e.height * sy);
        hole = [web convertRect:hole toView:owner.view];
        if (!NSIntersectsRect(hole, owner.view.bounds)) continue;
        CGFloat rx = e.cornerRadius * sx, ry = e.cornerRadius * sy;
        [hitExclusions addObject:[NSBezierPath bezierPathWithRoundedRect:hole xRadius:rx yRadius:ry]];
        // Ghostty's layer-hosting view uses layer coordinates independently of
        // AppKit's flipped view coordinates.
        if (owner.view.isFlipped != owner.view.layer.geometryFlipped)
            hole.origin.y = owner.view.bounds.size.height - NSMaxY(hole);
        CAShapeLayer *cutout = [CAShapeLayer layer];
        cutout.frame = owner.view.layer.bounds;
        cutout.contentsScale = window.backingScaleFactor;
        cutout.fillRule = kCAFillRuleEvenOdd;
        CGMutablePathRef path = CGPathCreateMutable();
        CGPathAddRect(path, NULL, cutout.bounds);
        CGPathAddRoundedRect(path, NULL, hole, rx, ry);
        cutout.path = path;
        CGPathRelease(path);
        if (lastMask) lastMask.mask = cutout;
        else mask = cutout;
        lastMask = cutout;
    }
    owner.view.tooltipExclusions = hitExclusions;
    owner.view.layer.mask = mask;
    [CATransaction commit];
    ghostty_surface_set_occlusion(owner.view.surface,
        (window.occlusionState & NSWindowOcclusionStateVisible) != 0);
    if (focus) [window makeFirstResponder:owner.view];
    [owner.view reportGeometry];
    return true;
}

// Navigation callbacks may run during Tauri window construction. Do not query
// Tauri's window registry there (its creation lock may still be held). Defer
// directly to AppKit's next main-queue turn instead.
void ac_native_terminal_hide_for_navigation(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        for (NSWindow *window in NSApp.windows) {
            ACNativeTerminal *owner = objc_getAssociatedObject(window, &ownerKey);
            if (!owner) continue;
            // Document navigation may bypass React unmount (reload or process
            // recovery). Release the attach client instead of retaining an
            // invisible viewer after the old document has gone away.
            [owner discardSurface];
        }
    });
}

void ac_native_terminal_close(void *nswindow) {
    [((ACNativeTerminal *)objc_getAssociatedObject((__bridge NSWindow *)nswindow, &ownerKey)) close];
}

// AX exposes the actual native viewport for inspection.
NSString *ac_native_terminal_text(void *nswindow) {
    ACNativeTerminal *owner = objc_getAssociatedObject((__bridge NSWindow *)nswindow, &ownerKey);
    if (!owner.view.surface) return nil;
    ghostty_selection_s selection = {
        .top_left = { .tag = GHOSTTY_POINT_VIEWPORT, .coord = GHOSTTY_POINT_COORD_TOP_LEFT },
        .bottom_right = { .tag = GHOSTTY_POINT_VIEWPORT, .coord = GHOSTTY_POINT_COORD_BOTTOM_RIGHT },
    };
    ghostty_text_s text;
    if (!ghostty_surface_read_text(owner.view.surface, selection, &text)) return nil;
    NSString *result = [[NSString alloc] initWithBytes:text.text length:text.text_len encoding:NSUTF8StringEncoding];
    ghostty_surface_free_text(owner.view.surface, &text);
    return result;
}
