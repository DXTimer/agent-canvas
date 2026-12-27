// Real AppKit/Metal/rmux renderer acceptance. No provider or agent is simulated.
// This workload checks rendering/lifecycle; real provider acceptance is separate.
#import <WebKit/WebKit.h>
#import <Carbon/Carbon.h>
#import <IOKit/hidsystem/IOLLEvent.h>
#include <mach/mach.h>
#include <sys/resource.h>
#include "ghostty.m"
#include <sys/stat.h>

static unsigned closedEvents;
static NSString *acceptanceRmux;
static bool controlledInput;
void ac_native_terminal_event(const char *__unused endpoint, const char *action) {
    if (!strcmp(action, "closed")) closedEvents++;
}
void ac_native_terminal_geometry(void *__unused nswindow, const char *endpoint, unsigned columns, unsigned rows, bool visible, bool focused) {
    if (!getenv("AGENT_CANVAS_NATIVE_ACCEPTANCE_VIEWPORT")) {
        // The standalone renderer benchmark has no daemon. Apply its reported
        // grid explicitly now that production rmux clients use ignore-size.
        // --viewport-only exercises the actual shared daemon arbiter instead.
        if (!visible || !acceptanceRmux) return;
        static NSMutableDictionary *applied;
        if (!applied) applied = [NSMutableDictionary new];
        NSString *session = [NSString stringWithUTF8String:endpoint];
        NSString *size = [NSString stringWithFormat:@"%u:%u", columns, rows];
        if ([applied[session] isEqualToString:size]) return;
        NSTask *resize = [NSTask new];
        resize.executableURL = [NSURL fileURLWithPath:acceptanceRmux];
        resize.arguments = @[@"-L", session, @"resize-window", @"-t", session,
            @"-x", [NSString stringWithFormat:@"%u", columns], @"-y", [NSString stringWithFormat:@"%u", rows]];
        NSCAssert([resize launchAndReturnError:nil], @"Benchmark grid resize could not start");
        [resize waitUntilExit];
        NSCAssert(resize.terminationStatus == 0, @"Benchmark grid resize failed");
        applied[session] = size;
        return;
    }
    NSDictionary *geometry = @{ @"endpoint": [NSString stringWithUTF8String:endpoint],
        @"cols": @(columns), @"rows": @(rows), @"visible": @(visible), @"focused": @(focused) };
    NSData *data = [NSJSONSerialization dataWithJSONObject:geometry options:0 error:nil];
    printf("GEOMETRY %s\n", [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String);
    fflush(stdout);
}
static void pump(double seconds) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (deadline.timeIntervalSinceNow > 0) {
        NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:deadline inMode:NSDefaultRunLoopMode dequeue:YES];
        // Input acceptance invokes the real handlers directly with known keys.
        // A registered bundle also receives live user typing; it must not
        // contaminate the isolated raw PTY's expected byte stream.
        bool keyboard = event.type == NSEventTypeKeyDown || event.type == NSEventTypeKeyUp || event.type == NSEventTypeFlagsChanged;
        if (event && !(controlledInput && keyboard)) [NSApp sendEvent:event];
        [NSApp updateWindows];
    }
}
// Only the input-method callbacks are controlled. keyDown/flagsChanged, preedit,
// Ghostty's encoder and the child PTY are the production implementations.
@interface ACInputAcceptanceView : ACGhosttyView
@property(nonatomic, copy) NSString *imeCommit;
@end
@implementation ACInputAcceptanceView
- (void)interpretKeyEvents:(NSArray<NSEvent *> *)events {
    if (self.imeCommit) [self insertText:self.imeCommit replacementRange:NSMakeRange(NSNotFound, 0)];
    else [self unmarkText];
}
@end

static NSEvent *inputEvent(NSWindow *window, NSEventType type, unsigned short code,
    NSEventModifierFlags flags, NSString *text) {
    return [NSEvent keyEventWithType:type location:NSZeroPoint modifierFlags:flags
        timestamp:0 windowNumber:window.windowNumber context:nil characters:text
        charactersIgnoringModifiers:text isARepeat:NO keyCode:code];
}
static void expectInput(NSString *path, NSMutableData *expected, NSString *addition, NSString *label) {
    [expected appendData:[addition dataUsingEncoding:NSUTF8StringEncoding]];
    double deadline = NSDate.timeIntervalSinceReferenceDate + 1;
    NSData *actual;
    do {
        pump(0.05);
        actual = [NSData dataWithContentsOfFile:path];
    } while (actual.length < expected.length && NSDate.timeIntervalSinceReferenceDate < deadline);
    NSCAssert([actual isEqualToData:expected], @"%@: expected %@, received %@", label, expected, actual);
}
static NSDictionary *inputAcceptance(NSWindow *window, const char *rmux, const char *prefix,
    NSString *directory, const char *python) {
    NSString *endpoint = [NSString stringWithFormat:@"%s-0", prefix];
    NSCAssert(ac_native_terminal_layout((__bridge void *)window, rmux, endpoint.UTF8String,
        0,0,1100,760,1100,760,true,false,NULL,0,true,13,false), @"Input runtime attach failed");
    ACNativeTerminal *owner = objc_getAssociatedObject(window, &ownerKey);
    [owner discardSurface];
    ACInputAcceptanceView *view = [[ACInputAcceptanceView alloc] initWithFrame:window.contentView.bounds];
    owner.view = view;
    view.owner = owner;
    view.wantsLayer = YES;
    [owner.webContent addSubview:view positioned:NSWindowAbove relativeTo:nil];
    NSString *path = [directory stringByAppendingPathComponent:@"input.bin"];
    NSString *command = [NSString stringWithFormat:@"%@ -u %@ %@",
        quote([NSString stringWithUTF8String:python]), quote([directory stringByAppendingPathComponent:@"input.py"]), quote(path)];
    ghostty_surface_config_s config = ghostty_surface_config_new();
    config.platform_tag = GHOSTTY_PLATFORM_MACOS;
    config.platform.macos.nsview = (__bridge void *)view;
    config.userdata = (__bridge void *)view;
    config.scale_factor = window.backingScaleFactor;
    config.command = command.UTF8String;
    view.surface = ghostty_surface_new(owner.app, &config);
    NSCAssert(view.surface, @"Raw input PTY failed");
    [view updateGeometry];
    [window makeFirstResponder:view];
    double deadline = NSDate.timeIntervalSinceReferenceDate + 3;
    while (![ac_native_terminal_text((__bridge void *)window) containsString:@"INPUT_READY"] && NSDate.timeIntervalSinceReferenceDate < deadline) pump(0.01);
    NSCAssert([ac_native_terminal_text((__bridge void *)window) containsString:@"INPUT_READY"], @"Raw input PTY did not enable Kitty keyboard mode");
    NSMutableData *expected = [NSMutableData new];
    ghostty_input_key_s baseline = { .action = GHOSTTY_ACTION_PRESS, .text = "BASE" };
    ghostty_surface_key(view.surface, baseline);
    expectInput(path, expected, @"BASE", @"Baseline prompt input");

    // Shift+Enter must be a key sequence even when bracketed paste is enabled.
    // The text/paste API sanitizes ESC and wraps the remaining text as a paste.
    [view keyDown:inputEvent(window, NSEventTypeKeyDown, kVK_Return, NSEventModifierFlagShift, @"\r")];
    expectInput(path, expected, @"\x1b[13;2u", @"Shift+Enter must preserve ESC without paste wrappers");
    [view keyUp:inputEvent(window, NSEventTypeKeyUp, kVK_Return, NSEventModifierFlagShift, @"\r")];
    expectInput(path, expected, @"\x1b[13;2:3u", @"Shift+Enter release must use the negotiated keyboard protocol");
    [view keyDown:inputEvent(window, NSEventTypeKeyDown, kVK_Return, 0, @"\r")];
    expectInput(path, expected, @"\x1b[13u", @"Plain Enter must retain its normal keyboard encoding");

    struct { unsigned short code; NSEventModifierFlags flags; const char *text; } cancellations[] = {
        { kVK_Delete, 0, "\x7f" },
        { kVK_ANSI_H, NSEventModifierFlagControl, "\x08" },
        { kVK_Escape, 0, "\x1b" },
        { kVK_Return, NSEventModifierFlagShift, "\r" },
    };
    unsigned imeChecks = 0;
    for (unsigned i = 0; i < sizeof(cancellations)/sizeof(cancellations[0]); i++) {
        [view setMarkedText:@"あ" selectedRange:NSMakeRange(1, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
        [view keyDown:inputEvent(window, NSEventTypeKeyDown, cancellations[i].code,
            cancellations[i].flags, [NSString stringWithUTF8String:cancellations[i].text])];
        NSCAssert(!view.hasMarkedText, @"Cancellation did not clear preedit");
        expectInput(path, expected, @"", @"IME cancellation must preserve preceding prompt input");
        imeChecks++;
    }
    // The child also enables bracketed paste. Committed composition must remain
    // ordinary UTF-8, without paste wrappers or the confirming Enter/Escape.
    for (NSNumber *code in @[@(kVK_Return), @(kVK_Escape)]) {
        view.imeCommit = @"日";
        [view setMarkedText:@"にち" selectedRange:NSMakeRange(2, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
        [view keyDown:inputEvent(window, NSEventTypeKeyDown, code.unsignedShortValue, 0, code.unsignedShortValue == kVK_Return ? @"\r" : @"\x1b")];
        expectInput(path, expected, @"日", @"IME commit must emit only committed text");
        imeChecks++;
    }
    view.imeCommit = @"\b";
    [view setMarkedText:@"あ" selectedRange:NSMakeRange(1, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    [view keyDown:inputEvent(window, NSEventTypeKeyDown, kVK_ANSI_H, NSEventModifierFlagControl, @"\b")];
    expectInput(path, expected, @"", @"IME control-text callback must not delete prompt input");
    imeChecks++;
    view.imeCommit = nil;

    // Candidate selection and dictation can commit outside interpretKeyEvents.
    // They must emit UTF-8 once, with no synthetic paste or confirming key.
    [view setMarkedText:@"にち" selectedRange:NSMakeRange(2, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    [view insertText:@"日" replacementRange:NSMakeRange(NSNotFound, 0)];
    NSCAssert(!view.hasMarkedText, @"Asynchronous commit did not clear preedit");
    expectInput(path, expected, @"日", @"Asynchronous IME commit must not use bracketed paste");
    [view insertText:[[NSAttributedString alloc] initWithString:@"café e\u0301 🦉"] replacementRange:NSMakeRange(NSNotFound, 0)];
    expectInput(path, expected, @"café e\u0301 🦉", @"Attributed asynchronous text must retain Unicode");
    for (NSString *control in @[@"", @"\b", @"\r", @"\x1b"]) {
        [view setMarkedText:@"あ" selectedRange:NSMakeRange(1, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
        [view insertText:control replacementRange:NSMakeRange(NSNotFound, 0)];
        NSCAssert(!view.hasMarkedText, @"Asynchronous cancellation did not clear preedit");
        expectInput(path, expected, @"", @"Asynchronous cancellation must not emit control or paste bytes");
    }

    // Kitty report-all + event-types (CSI > 11 u) reports physical modifiers.
    // Expected wire bytes are protocol values, independent of our key handler.
    struct { unsigned short left, right; NSEventModifierFlags flag, leftFlag, rightFlag; unsigned leftKitty, rightKitty, kittyMods; } modifiers[] = {
        { kVK_Shift, kVK_RightShift, NSEventModifierFlagShift, NX_DEVICELSHIFTKEYMASK, NX_DEVICERSHIFTKEYMASK, 57441, 57447, 2 },
        { kVK_Control, kVK_RightControl, NSEventModifierFlagControl, NX_DEVICELCTLKEYMASK, NX_DEVICERCTLKEYMASK, 57442, 57448, 5 },
        { kVK_Option, kVK_RightOption, NSEventModifierFlagOption, NX_DEVICELALTKEYMASK, NX_DEVICERALTKEYMASK, 57443, 57449, 3 },
        { kVK_Command, kVK_RightCommand, NSEventModifierFlagCommand, NX_DEVICELCMDKEYMASK, NX_DEVICERCMDKEYMASK, 57444, 57450, 9 },
        { kVK_CapsLock, kVK_CapsLock, NSEventModifierFlagCapsLock, NSEventModifierFlagCapsLock, NSEventModifierFlagCapsLock, 57358, 57358, 65 },
    };
    unsigned modifierChecks = 0;
    for (unsigned i = 0; i < sizeof(modifiers)/sizeof(modifiers[0]); i++) {
        BOOL hasSides = modifiers[i].left != modifiers[i].right;
        for (unsigned side = 0; side < (hasSides ? 2 : 1); side++) {
            unsigned short code = side ? modifiers[i].right : modifiers[i].left;
            NSEventModifierFlags flag = side ? modifiers[i].rightFlag : modifiers[i].leftFlag;
            unsigned kitty = side ? modifiers[i].rightKitty : modifiers[i].leftKitty;
            [view flagsChanged:inputEvent(window, NSEventTypeFlagsChanged, code, modifiers[i].flag | flag, @"")];
            expectInput(path, expected, [NSString stringWithFormat:@"\x1b[%u;%uu", kitty, modifiers[i].kittyMods], @"Modifier press");
            [view flagsChanged:inputEvent(window, NSEventTypeFlagsChanged, code, 0, @"")];
            expectInput(path, expected, [NSString stringWithFormat:@"\x1b[%u;1:3u", kitty], @"Modifier release");
            modifierChecks += 2;
            if (!hasSides) continue;
            // Releasing this side while its partner remains held must be a
            // release even though the aggregate modifier flag remains set.
            [view flagsChanged:inputEvent(window, NSEventTypeFlagsChanged, code,
                modifiers[i].flag | modifiers[i].leftFlag | modifiers[i].rightFlag, @"")];
            expectInput(path, expected, [NSString stringWithFormat:@"\x1b[%u;%uu", kitty, modifiers[i].kittyMods], @"Both-side modifier press");
            NSEventModifierFlags remaining = side ? modifiers[i].leftFlag : modifiers[i].rightFlag;
            [view flagsChanged:inputEvent(window, NSEventTypeFlagsChanged, code, modifiers[i].flag | remaining, @"")];
            expectInput(path, expected, [NSString stringWithFormat:@"\x1b[%u;%u:3u", kitty, modifiers[i].kittyMods], @"One-side release while partner held");
            modifierChecks += 2;
        }
    }
    [view flagsChanged:inputEvent(window, NSEventTypeFlagsChanged, kVK_Function, NSEventModifierFlagFunction, @"")];
    expectInput(path, expected, @"", @"Unmapped flags change");
    [view setMarkedText:@"あ" selectedRange:NSMakeRange(1, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    [view flagsChanged:inputEvent(window, NSEventTypeFlagsChanged, kVK_Shift, NSEventModifierFlagShift | NX_DEVICELSHIFTKEYMASK, @"")];
    expectInput(path, expected, @"", @"Modifier belongs to active IME");
    [view unmarkText];
    modifierChecks += 2;
    NSPasteboard *clipboard = NSPasteboard.generalPasteboard;
    NSMutableArray *savedClipboard = [NSMutableArray new];
    for (NSPasteboardItem *item in clipboard.pasteboardItems) {
        NSPasteboardItem *saved = [NSPasteboardItem new];
        for (NSString *type in item.types) {
            NSData *data = [item dataForType:type];
            if (data) [saved setData:data forType:type];
        }
        [savedClipboard addObject:saved];
    }
    @try {
        [window makeKeyAndOrderFront:nil];
        [window makeMainWindow];
        [window makeFirstResponder:view];
        NSCAssert([NSApp sendAction:@selector(selectAll:) to:nil from:nil], @"Edit Select All did not reach the native responder");
        NSCAssert(ghostty_surface_has_selection(view.surface), @"Edit Select All did not select Ghostty content");
        NSCAssert([NSApp sendAction:@selector(copy:) to:nil from:nil], @"Edit Copy did not reach the native responder");
        NSCAssert([[clipboard stringForType:NSPasteboardTypeString] containsString:@"INPUT_READY"], @"Edit Copy did not copy Ghostty selection");
        NSCAssert(NSRunningApplication.currentApplication.bundleIdentifier != nil, @"Native clipboard acceptance requires a bundled application identity");
        // Keep the real copy available for background clipboard managers to
        // observe before the paste check replaces it and restores the board.
        pump(1.0);
        [clipboard clearContents];
        [clipboard setString:@"MENU_PASTE" forType:NSPasteboardTypeString];
        NSCAssert([NSApp sendAction:@selector(paste:) to:nil from:nil], @"Edit Paste did not reach the native responder");
        expectInput(path, expected, @"\x1b[200~MENU_PASTE\x1b[201~", @"Edit Paste must invoke Ghostty's bracketed paste");
    } @finally {
        [clipboard clearContents];
        if (savedClipboard.count) [clipboard writeObjects:savedClipboard];
    }
    [owner discardSurface];
    pump(0.1);
    return @{ @"asynchronousImeChecks": @6, @"shiftEnterChecks": @3, @"imeChecks": @(imeChecks), @"modifierChecks": @(modifierChecks), @"editMenuChecks": @3,
        @"clipboardSourceBundleIdentifier": NSRunningApplication.currentApplication.bundleIdentifier,
        @"imeScope": @"Controlled AppKit input-method callbacks; actual native handlers, Ghostty encoder and raw PTY", @"kittyFlags": @11 };
}
static NSDictionary *memory(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    NSCAssert(task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) == KERN_SUCCESS, @"Memory query failed");
    return @{ @"rssMiB": @(info.resident_size / 1048576.0), @"footprintMiB": @(info.phys_footprint / 1048576.0) };
}
static void viewportPhase(NSString *directory, const char *phase) {
    pump(0.2);
    printf("PHASE %s\n", phase);
    fflush(stdout);
    NSString *ack = [directory stringByAppendingPathComponent:[NSString stringWithUTF8String:phase]];
    double deadline = NSDate.timeIntervalSinceReferenceDate + 5;
    while (![[NSFileManager defaultManager] fileExistsAtPath:ack] && NSDate.timeIntervalSinceReferenceDate < deadline) pump(0.01);
    NSCAssert([[NSFileManager defaultManager] fileExistsAtPath:ack], @"Viewport phase was not verified: %s", phase);
}
static void viewportAcceptance(NSWindow *window, const char *rmux, const char *prefix, NSString *directory) {
    NSString *endpoint = [NSString stringWithFormat:@"%s-0", prefix];
    NSCAssert(ac_native_terminal_layout((__bridge void *)window, rmux, endpoint.UTF8String,
        0,0,1100,760,1100,760,true,true,NULL,0,true,13,false), @"Viewport attach failed");
    double deadline = NSDate.timeIntervalSinceReferenceDate + 3;
    while (![ac_native_terminal_text((__bridge void *)window) containsString:@"NATIVE_WORKLOAD_0"] && NSDate.timeIntervalSinceReferenceDate < deadline) pump(0.01);
    NSCAssert([ac_native_terminal_text((__bridge void *)window) containsString:@"NATIVE_WORKLOAD_0"], @"Real rmux viewport did not arrive");
    viewportPhase(directory, "initial");
    NSCAssert(ac_native_terminal_layout((__bridge void *)window, rmux, endpoint.UTF8String,
        0,0,800,500,1100,760,true,true,NULL,0,true,13,false), @"Viewport resize failed");
    viewportPhase(directory, "resized");
    NSCAssert(ac_native_terminal_layout((__bridge void *)window, rmux, endpoint.UTF8String,
        0,0,0,0,1100,760,false,false,NULL,0,true,13,false), @"Viewport hide failed");
    viewportPhase(directory, "hidden");
    NSCAssert(ac_native_terminal_layout((__bridge void *)window, rmux, endpoint.UTF8String,
        0,0,1100,760,1100,760,true,true,NULL,0,true,26,false), @"Viewport zoom/restore failed");
    viewportPhase(directory, "restored");
    ac_native_terminal_hide_for_navigation();
    viewportPhase(directory, "closed");
}
static double cpu(void) {
    struct rusage r;
    getrusage(RUSAGE_SELF, &r);
    return r.ru_utime.tv_sec + r.ru_utime.tv_usec / 1e6 + r.ru_stime.tv_sec + r.ru_stime.tv_usec / 1e6;
}
int main(int argc, char **argv) {
    @autoreleasepool {
        NSCAssert(argc == 7, @"Usage: acceptance rmux endpoint-prefix resources directory python mode");
        acceptanceRmux = [NSString stringWithUTF8String:argv[1]];
        setenv("GHOSTTY_RESOURCES_DIR", argv[3], 1);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,1100,760)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable backing:NSBackingStoreBuffered defer:NO];
        window.title = @"Agent Canvas native renderer acceptance";
        WKWebView *web = [[WKWebView alloc] initWithFrame:window.contentView.bounds];
        web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [window.contentView addSubview:web];
        [web loadHTMLString:@"<body>Native renderer acceptance</body>" baseURL:nil];
        [NSApp finishLaunching];
        [window center];
        [window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        pump(0.2);
        if (!strcmp(argv[6], "viewport-only")) {
            viewportAcceptance(window, argv[1], argv[2], [NSString stringWithUTF8String:argv[4]]);
            ac_native_terminal_close((__bridge void *)window);
            return 0;
        }
        controlledInput = true;
        NSDictionary *input = inputAcceptance(window, argv[1], argv[2], [NSString stringWithUTF8String:argv[4]], argv[5]);
        controlledInput = false;
        if (!strcmp(argv[6], "input-only")) {
            ac_native_terminal_close((__bridge void *)window);
            puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:input options:NSJSONWritingPrettyPrinted error:nil] encoding:NSUTF8StringEncoding].UTF8String);
            return 0;
        }
        NSMutableArray *samples = [NSMutableArray new], *latencies = [NSMutableArray new];
        ghostty_app_t runtime = NULL;
        NSString *endpoint = nil;
        for (unsigned i = 0; i < 220; i++) {
            @autoreleasepool {
                endpoint = [NSString stringWithFormat:@"%s-%u", argv[2], i % 8];
                bool dark = (i / 8) % 2 == 0;
                float fontSize = 13 + (i % 3) * 1.3;
                double start = NSDate.timeIntervalSinceReferenceDate;
                NSCAssert(ac_native_terminal_layout((__bridge void *)window, argv[1], endpoint.UTF8String,
                    0,0,1100,760,1100,760,true,false,NULL,0,dark,fontSize,false), @"Native attach failed");
                ACNativeTerminal *owner = objc_getAssociatedObject(window, &ownerKey);
                if (!runtime) runtime = owner.app;
                NSCAssert(window.occlusionState & NSWindowOcclusionStateVisible, @"Benchmark terminal is occluded");
                NSCAssert(runtime == owner.app, @"Runtime recreated during switch");
                NSString *marker = [NSString stringWithFormat:@"NATIVE_WORKLOAD_%u", i % 8];
                NSString *text = nil;
                do {
                    pump(0.005);
                    text = ac_native_terminal_text((__bridge void *)window);
                } while ((!([text containsString:marker]) || !owner.view.layer.contents) && NSDate.timeIntervalSinceReferenceDate - start < 3);
                NSCAssert([text containsString:marker], @"Real rmux viewport did not arrive");
                NSCAssert(owner.view.layer.contents != nil, @"Metal frame was not presented");
                if (i >= 20) [latencies addObject:@((NSDate.timeIntervalSinceReferenceDate - start) * 1000)];
                unsigned views = 0;
                for (NSView *view in window.contentView.subviews) if ([view isKindOfClass:ACGhosttyView.class]) views++;
                NSCAssert(views == 1, @"Native views leaked during switch");
                NSCAssert(closedEvents == 0, @"Discarded surface closed its replacement");
                if (i % 20 == 19) {
                    pump(0.2);
                    [samples addObject:@{ @"switches": @(i+1), @"memory": memory() }];
                }
            }
        }
        ACNativeTerminal *owner = objc_getAssociatedObject(window, &ownerKey);
        ghostty_surface_t surface = owner.view.surface;
        ghostty_surface_size_s before = ghostty_surface_size(surface);
        NSCAssert(ac_native_terminal_layout((__bridge void *)window, argv[1], endpoint.UTF8String,
            0,0,1100,760,1100,760,true,false,NULL,0,true,26,false), @"Zoom failed");
        pump(0.2);
        ghostty_surface_size_s after = ghostty_surface_size(surface);
        NSCAssert(owner.view.surface == surface, @"Appearance recreated live surface");
        NSCAssert(after.columns < before.columns && after.rows < before.rows, @"Persisted zoom did not resize grid");
        // The real rmux workload paints 300 8-KiB ANSI frames over five seconds.
        NSString *trigger = [NSString stringWithFormat:@"%s/%u", argv[4], 219 % 8];
        double streamStart = NSDate.timeIntervalSinceReferenceDate, streamCPU = cpu();
        [@"start" writeToFile:trigger atomically:YES encoding:NSUTF8StringEncoding error:nil];
        do { pump(0.01); } while (![ac_native_terminal_text((__bridge void *)window) containsString:@"NATIVE_STREAM_DONE"] && NSDate.timeIntervalSinceReferenceDate-streamStart < 10);
        NSCAssert([ac_native_terminal_text((__bridge void *)window) containsString:@"NATIVE_STREAM_DONE"], @"Stream output was lost");
        double streamSeconds = NSDate.timeIntervalSinceReferenceDate-streamStart;
        double streamCPUPercent = (cpu()-streamCPU)/streamSeconds*100;
        double idleStart = cpu();
        pump(2);
        double visibleCPU = (cpu() - idleStart) / 2 * 100;
        NSCAssert(ac_native_terminal_layout((__bridge void *)window, argv[1], endpoint.UTF8String,
            0,0,0,0,1100,760,false,false,NULL,0,true,26,false), @"Hide failed");
        NSCAssert(owner.view.surface == surface, @"Dialog hide destroyed surface");
        idleStart = cpu();
        pump(2);
        double hiddenCPU = (cpu() - idleStart) / 2 * 100;
        NSCAssert(ac_native_terminal_layout((__bridge void *)window, argv[1], endpoint.UTF8String,
            0,0,0,0,1100,760,false,false,NULL,0,true,26,true), @"Release failed");
        NSCAssert(!owner.view.surface, @"Route cleanup retained a viewer");
        NSCAssert(ac_native_terminal_layout((__bridge void *)window, argv[1], endpoint.UTF8String,
            0,0,1100,760,1100,760,true,false,NULL,0,true,26,false), @"Navigation probe attach failed");
        ac_native_terminal_hide_for_navigation();
        pump(0.05);
        NSCAssert(!owner.view.surface, @"Document navigation retained an invisible viewer");
        pump(1);
        NSArray *ordered = [latencies sortedArrayUsingSelector:@selector(compare:)];
        NSDictionary *result = @{ @"input": input, @"switches": @220, @"measuredSwitches": @(latencies.count),
            @"runtimeCount": @1, @"maxNativeViews": @1, @"staleCloseEvents": @(closedEvents),
            @"attachToViewportMedianMs": ordered[ordered.count/2], @"attachToViewportP95Ms": ordered[(ordered.count*95)/100],
            @"streamFrames": @300, @"streamBytes": @(300*8192), @"streamSeconds": @(streamSeconds), @"streamCPUPercent": @(streamCPUPercent),
            @"visibleIdleCPUPercent": @(visibleCPU), @"hiddenIdleCPUPercent": @(hiddenCPU),
            @"samples": samples, @"releasedMemory": memory(),
            @"zoomGridBefore": @{ @"columns": @(before.columns), @"rows": @(before.rows) },
            @"zoomGridAfter": @{ @"columns": @(after.columns), @"rows": @(after.rows) }
        };
        puts([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:result options:NSJSONWritingPrettyPrinted error:nil] encoding:NSUTF8StringEncoding].UTF8String);
        ac_native_terminal_close((__bridge void *)window);
        return 0;
    }
}
