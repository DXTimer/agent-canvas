#import <AppKit/AppKit.h>
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>

bool ac_write_clipboard(const uint8_t *bytes, size_t length) {
    NSString *text = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
    if (!text) return false;
    NSPasteboard *pasteboard = NSPasteboard.generalPasteboard;
    [pasteboard clearContents];
    return [pasteboard setString:text forType:NSPasteboardTypeString];
}

extern void ac_open_session(const char *identifier);
extern void ac_window_activity(bool visible, bool focused);

void ac_observe_window(void *pointer) {
    NSWindow *window = (__bridge NSWindow *)pointer;
    void (^report)(void) = ^{
        bool visible = window.visible && !window.miniaturized &&
            !NSApp.hidden && (window.occlusionState & NSWindowOcclusionStateVisible) != 0;
        ac_window_activity(visible, visible && window.keyWindow && NSApp.active);
    };
    // One main window for the application's lifetime. Keep the observers and
    // report on AppKit's thread; focus alone does not mean a window is hidden.
    static NSMutableArray *observers;
    observers = [NSMutableArray new];
    for (NSNotificationName name in @[
        NSWindowDidChangeOcclusionStateNotification, NSWindowDidMiniaturizeNotification,
        NSWindowDidDeminiaturizeNotification, NSWindowDidBecomeKeyNotification,
        NSWindowDidResignKeyNotification]) {
        [observers addObject:[NSNotificationCenter.defaultCenter addObserverForName:name object:window
            queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { (void)note; report(); }]];
    }
    for (NSNotificationName name in @[
        NSApplicationDidHideNotification, NSApplicationDidUnhideNotification,
        NSApplicationDidBecomeActiveNotification, NSApplicationDidResignActiveNotification]) {
        [observers addObject:[NSNotificationCenter.defaultCenter addObserverForName:name object:NSApp
            queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { (void)note; report(); }]];
    }
    report();
}

@interface ACNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end
@implementation ACNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))completion {
    NSString *session = response.notification.request.content.userInfo[@"sessionId"];
    if (session.length > 0) ac_open_session(session.UTF8String);
    completion();
}
@end
static ACNotificationDelegate *notificationDelegate;

static UNUserNotificationCenter *notificationCenter(void) {
    // `tauri dev` runs an executable outside an .app. macOS throws an
    // NSInternalInconsistencyException if it has no notification bundle proxy.
    if (![[NSBundle.mainBundle.bundleURL pathExtension] isEqualToString:@"app"])
        return nil;
    return [UNUserNotificationCenter currentNotificationCenter];
}

void ac_initialize_notifications(void) {
    UNUserNotificationCenter *center = notificationCenter();
    if (!center) return;
    notificationDelegate = [ACNotificationDelegate new];
    center.delegate = notificationDelegate;
}

bool ac_enable_notifications(void) {
    UNUserNotificationCenter *center = notificationCenter();
    if (!center) return false;
    dispatch_semaphore_t completed = dispatch_semaphore_create(0);
    __block bool allowed = false;
    [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound completionHandler:^(BOOL granted, NSError *error) {
        allowed = granted && error == nil;
        dispatch_semaphore_signal(completed);
    }];
    dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC));
    return allowed;
}

bool ac_notify_session(const char *identifier, const char *title) {
    // The Rust monitor is a long-lived thread without AppKit's event-loop pool.
    @autoreleasepool {
        UNUserNotificationCenter *center = notificationCenter();
        if (!center) return false;
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = [NSString stringWithUTF8String:title];
        content.body = @"This session needs your attention.";
        content.userInfo = @{ @"sessionId": [NSString stringWithUTF8String:identifier] };
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:[NSString stringWithUTF8String:identifier] content:content trigger:nil];
        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        __block bool succeeded = false;
        [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
            succeeded = error == nil;
            dispatch_semaphore_signal(completed);
        }];
        dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC));
        return succeeded;
    }
}
#ifdef AC_HAS_SPARKLE
#import <Sparkle/Sparkle.h>
static SPUStandardUpdaterController *updater;
extern bool ac_runtime_prepare_update(void);
extern void ac_runtime_cancel_update(void);
static bool installationPending = false;
static bool installationPrepared = false;

@interface ACUpdaterDelegate : NSObject <SPUUpdaterDelegate>
@property(nonatomic, copy) void (^installHandler)(void);
@property(nonatomic) BOOL preparing;
@end
@implementation ACUpdaterDelegate
- (void)prepareInstallation {
    if (self.preparing || !self.installHandler) return;
    self.preparing = YES;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        bool ready = ac_runtime_prepare_update();
        dispatch_async(dispatch_get_main_queue(), ^{
            self.preparing = NO;
            if (!self.installHandler) return;
            if (ready) {
                installationPrepared = true;
                void (^handler)(void) = self.installHandler;
                self.installHandler = nil;
                handler();
            } else {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self prepareInstallation]; });
            }
        });
    });
}
- (BOOL)updater:(SPUUpdater *)sender shouldPostponeRelaunchForUpdate:(SUAppcastItem *)item untilInvokingBlock:(void (^)(void))handler {
    installationPending = true;
    self.installHandler = handler;
    [self prepareInstallation];
    return YES;
}
- (BOOL)updater:(SPUUpdater *)sender willInstallUpdateOnQuit:(SUAppcastItem *)item immediateInstallationBlock:(void (^)(void))handler {
    installationPending = true;
    self.installHandler = handler;
    [self prepareInstallation];
    return YES;
}
- (void)updater:(SPUUpdater *)sender willInstallUpdate:(SUAppcastItem *)item { installationPending = true; }
- (void)updater:(SPUUpdater *)sender didAbortWithError:(NSError *)error {
    installationPending = false;
    installationPrepared = false;
    self.installHandler = nil;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ ac_runtime_cancel_update(); });
}
@end
static ACUpdaterDelegate *delegate;
#endif

bool ac_may_terminate(void) {
#ifdef AC_HAS_SPARKLE
    return !installationPending || installationPrepared;
#else
    return true;
#endif
}

bool ac_start_updates(void) {
#ifdef AC_HAS_SPARKLE
    if (updater) return true;
    NSString *key = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"SUPublicEDKey"];
    if (key.length == 0) return false;
    delegate = [ACUpdaterDelegate new];
    updater = [[SPUStandardUpdaterController alloc] initWithStartingUpdater:NO updaterDelegate:delegate userDriverDelegate:nil];
    NSError *error = nil;
    return [updater.updater startUpdater:&error];
#else
    return false;
#endif
}

bool ac_check_updates(void) {
#ifdef AC_HAS_SPARKLE
    if (!ac_start_updates()) return false;
    [updater checkForUpdates:nil];
    return true;
#else
    return false;
#endif
}

bool ac_set_login(bool enabled) {
    SMAppService *service = [SMAppService loginItemServiceWithIdentifier:@"com.simplyq.agentcanvas.host"];
    if (enabled && service.status == SMAppServiceStatusEnabled) return true;
    if (!enabled && service.status == SMAppServiceStatusNotRegistered) return true;
    NSError *error = nil;
    if (enabled) return [service registerAndReturnError:&error];
    dispatch_semaphore_t completed = dispatch_semaphore_create(0);
    __block bool succeeded = false;
    [service unregisterWithCompletionHandler:^(NSError *failure) {
        succeeded = failure == nil;
        dispatch_semaphore_signal(completed);
    }];
    // The completion is delivered after the old helper exits; reopening it
    // before that point could merely activate a process macOS is about to kill.
    dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC));
    return succeeded;
}
