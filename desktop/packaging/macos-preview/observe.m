// Native desktop acceptance helper for disposable public GitHub-hosted macOS
// runners only. No screenshots, global input, TCC changes, user file reads,
// browser downloads/launches, signing, or app manipulation by name.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
#include <errno.h>

static NSString *const ExpectedTitle = @"OpenBrowser (migration preview)";
static NSString *const ExpectedBundleID = @"io.github.zhu748.openbrowser.migration-preview-smoke";

static NSString *canonical(NSURL *url) {
    return url.URLByResolvingSymlinksInPath.URLByStandardizingPath.path;
}
static BOOL privateDirectory(NSURL *url) {
    struct stat st;
    return lstat(url.fileSystemRepresentation, &st) == 0 && S_ISDIR(st.st_mode) &&
        st.st_uid == geteuid() && (st.st_mode & 0077) == 0;
}
static BOOL absent(NSURL *url) {
    struct stat st;
    return lstat(url.fileSystemRepresentation, &st) != 0 && errno == ENOENT;
}
static BOOL plainRegular(NSURL *url) {
    struct stat st;
    return lstat(url.fileSystemRepresentation, &st) == 0 && S_ISREG(st.st_mode);
}
static BOOL lowercaseHex(NSString *value, NSUInteger length) {
    NSCharacterSet *notHex = [[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"] invertedSet];
    return value.length == length && [value rangeOfCharacterFromSet:notHex].location == NSNotFound;
}
static BOOL validateDisposablePaths(NSDictionary *env, NSURL *bundle, NSURL *home, NSURL *workdir, NSURL *receipt, NSURL *binary) {
    if (![env[@"GITHUB_ACTIONS"] isEqualToString:@"true"] ||
        ![env[@"RUNNER_ENVIRONMENT"] isEqualToString:@"github-hosted"] ||
        ![env[@"RUNNER_OS"] isEqualToString:@"macOS"] ||
        ![env[@"RUNNER_ARCH"] isEqualToString:@"ARM64"] ||
        ![env[@"GITHUB_REPOSITORY"] isEqualToString:@"zhu748/OpenBrowser"] ||
        ![env[@"GITHUB_REF"] isEqualToString:@"refs/heads/refactor/wails-go-react"] ||
        !lowercaseHex(env[@"GITHUB_SHA"],40) || !lowercaseHex(env[@"PREVIEW_BINARY_SHA256"],64) ||
        ![env[@"RUNNER_TEMP"] isKindOfClass:[NSString class]]) return NO;
    NSURL *root = bundle.URLByDeletingLastPathComponent;
    NSURL *evidence = receipt.URLByDeletingLastPathComponent;
    NSString *tempPrefix = [canonical([NSURL fileURLWithPath:env[@"RUNNER_TEMP"]]) stringByAppendingString:@"/"];
    if (![canonical(root) hasPrefix:tempPrefix] ||
        ![root.lastPathComponent hasPrefix:@"openbrowser-macos-preview."] ||
        ![bundle.lastPathComponent isEqualToString:@"OpenBrowser-preview.app"] ||
        ![canonical(bundle) isEqualToString:[canonical(root) stringByAppendingPathComponent:@"OpenBrowser-preview.app"]] ||
        ![canonical(binary) isEqualToString:[canonical(bundle) stringByAppendingPathComponent:@"Contents/MacOS/OpenBrowser-preview"]] ||
        ![home.lastPathComponent isEqualToString:@"home"] || ![workdir.lastPathComponent isEqualToString:@"work"] ||
        ![evidence.lastPathComponent isEqualToString:@"evidence"] || ![receipt.lastPathComponent isEqualToString:@"window.json"] ||
        ![canonical(home.URLByDeletingLastPathComponent) isEqualToString:canonical(root)] ||
        ![canonical(workdir.URLByDeletingLastPathComponent) isEqualToString:canonical(root)] ||
        ![canonical(evidence.URLByDeletingLastPathComponent) isEqualToString:canonical(root)] ||
        !privateDirectory(root) || !privateDirectory(home) || !privateDirectory(workdir) || !privateDirectory(evidence) ||
        !plainRegular(binary) || !absent(receipt)) return NO;
    NSURL *preview = [home URLByAppendingPathComponent:@"Library/Application Support/OpenBrowser-Migration-Preview"];
    return absent(preview); // refuse to reuse any existing preview data
}
static void pump(void) {
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.20]];
    // A command-line run loop without a source can return immediately.
    // Keep polling bounded even then, rather than spinning on Quartz.
    [NSThread sleepForTimeInterval:0.15];
}
static BOOL before(NSDate *deadline) { return deadline.timeIntervalSinceNow > 0; }

static NSRunningApplication *exactApp(NSTask *child, NSURL *bundle, NSURL *binary) {
    if (!child.isRunning) return nil;
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:child.processIdentifier];
    if (!app || app.terminated || app.processIdentifier != child.processIdentifier ||
        ![app.bundleIdentifier isEqualToString:ExpectedBundleID] ||
        ![canonical(app.bundleURL) isEqualToString:canonical(bundle)] ||
        ![canonical(app.executableURL) isEqualToString:canonical(binary)]) return nil;
    return app;
}

static NSArray *windows(CGWindowListOption option) {
    return CFBridgingRelease(CGWindowListCopyWindowInfo(option, kCGNullWindowID));
}
static BOOL normalBounds(NSDictionary *row, CGRect *bounds) {
    NSDictionary *raw = row[(__bridge NSString *)kCGWindowBounds];
    return [raw isKindOfClass:[NSDictionary class]] &&
        CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)raw, bounds) &&
        !CGRectIsInfinite(*bounds) && !CGRectIsNull(*bounds) &&
        bounds->size.width >= 64 && bounds->size.height >= 64;
}
static NSArray *ownedVisibleWindows(pid_t pid) {
    NSArray *all = windows(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements);
    if (!all) return nil;
    NSMutableArray *owned = [NSMutableArray array];
    for (NSDictionary *row in all) {
        NSNumber *owner = row[(__bridge NSString *)kCGWindowOwnerPID];
        NSNumber *layer = row[(__bridge NSString *)kCGWindowLayer];
        NSNumber *number = row[(__bridge NSString *)kCGWindowNumber];
        CGRect bounds;
        if ([owner isKindOfClass:[NSNumber class]] && owner.intValue == pid &&
            [layer isKindOfClass:[NSNumber class]] && layer.intValue == 0 &&
            [number isKindOfClass:[NSNumber class]] && number.unsignedIntValue != 0 &&
            normalBounds(row, &bounds)) {
            [owned addObject:row];
        }
    }
    return owned;
}
static BOOL exactWindowGone(pid_t pid, CGWindowID window, BOOL *observable) {
    NSArray *all = windows(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements);
    *observable = all != nil;
    if (!all) return NO;
    for (NSDictionary *row in all) {
        NSNumber *owner = row[(__bridge NSString *)kCGWindowOwnerPID];
        NSNumber *number = row[(__bridge NSString *)kCGWindowNumber];
        if ([owner isKindOfClass:[NSNumber class]] && owner.intValue == pid &&
            [number isKindOfClass:[NSNumber class]] && number.unsignedIntValue == window) return NO;
    }
    return YES;
}

static CFTypeRef copyAX(AXUIElementRef element, CFStringRef attr) CF_RETURNS_RETAINED;
static CFTypeRef copyAX(AXUIElementRef element, CFStringRef attr) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, attr, &value) != kAXErrorSuccess) {
        if (value) CFRelease(value);
        return NULL;
    }
    return value;
}
static NSString *axString(AXUIElementRef element, CFStringRef attr) {
    CFTypeRef value = copyAX(element, attr);
    if (!value) return nil;
    if (CFGetTypeID(value) != CFStringGetTypeID()) {
        CFRelease(value);
        return nil;
    }
    return CFBridgingRelease(value);
}
static BOOL ownedAX(AXUIElementRef element, pid_t pid) {
    pid_t owner = 0;
    return AXUIElementGetPid(element, &owner) == kAXErrorSuccess && owner == pid;
}
static AXUIElementRef exactAXWindow(pid_t pid) CF_RETURNS_RETAINED;
static AXUIElementRef exactAXWindow(pid_t pid) {
    if (!AXIsProcessTrusted()) return NULL; // Never prompt or modify TCC.
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    AXUIElementSetMessagingTimeout(app, 0.3);
    CFTypeRef list = copyAX(app, kAXWindowsAttribute);
    AXUIElementRef found = NULL;
    if (list && CFGetTypeID(list) == CFArrayGetTypeID() && CFArrayGetCount((CFArrayRef)list) <= 16) {
        CFArrayRef items = (CFArrayRef)list;
        for (CFIndex i = 0; i < CFArrayGetCount(items); ++i) {
            CFTypeRef item = CFArrayGetValueAtIndex(items, i);
            if (!item || CFGetTypeID(item) != AXUIElementGetTypeID()) continue;
            AXUIElementRef window = (AXUIElementRef)item;
            AXUIElementSetMessagingTimeout(window, 0.3);
            if (ownedAX(window, pid) &&
                [axString(window, kAXRoleAttribute) isEqualToString:@"AXWindow"] &&
                [axString(window, kAXTitleAttribute) isEqualToString:ExpectedTitle]) {
                if (found) { CFRelease(found); found = NULL; break; } // ambiguous
                found = (AXUIElementRef)CFRetain(window);
            }
        }
    }
    if (list) CFRelease(list);
    CFRelease(app);
    return found;
}

// Query only descendants of the already verified owner window; count and
// time bound the optional WebKit AXWebArea observation. Never read text/URLs.
static BOOL observedWebArea(AXUIElementRef window) {
    if (!window) return NO;
    NSMutableArray *queue = [NSMutableArray arrayWithObject:(__bridge id)window];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:3.0];
    for (NSUInteger i = 0; i < queue.count && i < 80 && before(deadline); ++i) {
        CFTypeRef item = (__bridge CFTypeRef)queue[i];
        if (CFGetTypeID(item) != AXUIElementGetTypeID()) continue;
        AXUIElementRef node = (AXUIElementRef)item;
        AXUIElementSetMessagingTimeout(node, 0.2);
        if ([axString(node, kAXRoleAttribute) isEqualToString:@"AXWebArea"]) return YES;
        CFTypeRef children = copyAX(node, kAXChildrenAttribute);
        if (children && CFGetTypeID(children) == CFArrayGetTypeID()) {
            CFArrayRef values = (CFArrayRef)children;
            for (CFIndex j = 0; j < CFArrayGetCount(values) && queue.count < 80; ++j) {
                CFTypeRef child = CFArrayGetValueAtIndex(values, j);
                if (child && CFGetTypeID(child) == AXUIElementGetTypeID()) {
                    [queue addObject:(__bridge id)child];
                }
            }
        }
        if (children) CFRelease(children);
    }
    return NO;
}
static BOOL pressExactClose(AXUIElementRef window, pid_t pid) {
    if (!window || !ownedAX(window, pid) || ![axString(window,kAXTitleAttribute) isEqualToString:ExpectedTitle]) return NO;
    CFTypeRef button = copyAX(window, kAXCloseButtonAttribute);
    BOOL accepted = NO;
    if (button && CFGetTypeID(button) == AXUIElementGetTypeID()) {
        AXUIElementRef close = (AXUIElementRef)button;
        AXUIElementSetMessagingTimeout(close, 0.3);
        if (ownedAX(close, pid)) accepted = AXUIElementPerformAction(close, kAXPressAction) == kAXErrorSuccess;
    }
    if (button) CFRelease(button);
    return accepted;
}

static NSDictionary *observeWindow(NSTask *child, BOOL *usedAX) {
    NSArray *owned = ownedVisibleWindows(child.processIdentifier);
    if (owned.count != 1) return nil; // no guessing among same-process windows
    NSDictionary *row = owned[0];
    id title = row[(__bridge NSString *)kCGWindowName];
    if ([title isKindOfClass:[NSString class]] && [title isEqualToString:ExpectedTitle]) {
        *usedAX = NO;
        return row;
    }
    // Screen-recording/privacy settings can redact Quartz window titles.
    // A nonempty incorrect title is never overridden. A missing title can
    // only be recovered by an exact, unique owner AX window identity.
    if (title && (![title isKindOfClass:[NSString class]] || [title length] > 0)) return nil;
    AXUIElementRef ax = exactAXWindow(child.processIdentifier);
    if (!ax) return nil;
    CFRelease(ax);
    *usedAX = YES;
    return row;
}
static BOOL waitExit(NSTask *child, NSTimeInterval timeout) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    while (child.isRunning && before(deadline)) pump();
    return !child.isRunning;
}

static int emit(NSURL *receipt, NSMutableDictionary *report, NSString *status, int code) {
    report[@"status"] = status;
    NSError *error = nil;
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:report options:(NSJSONWritingPrettyPrinted | NSJSONWritingSortedKeys) error:&error];
    if (!bytes || ![bytes writeToURL:receipt options:NSDataWritingAtomic error:&error]) {
        fprintf(stderr, "native preview evidence write failed\n");
        return 3;
    }
    printf("macOS native preview GUI status: %s\n", status.UTF8String);
    return code;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        // bundle, fresh synthetic HOME, synthetic tmp/workdir, receipt path
        if (argc != 5) {
            fprintf(stderr, "usage: observe bundle.app synthetic-home workdir receipt.json\n");
            return 3;
        }
        NSURL *bundle = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[1]] isDirectory:YES];
        NSURL *home = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[2]] isDirectory:YES];
        NSURL *workdir = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[3]] isDirectory:YES];
        NSURL *receipt = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[4]]];
        NSURL *binary = [bundle URLByAppendingPathComponent:@"Contents/MacOS/OpenBrowser-preview"];
        NSDictionary *env = NSProcessInfo.processInfo.environment;
        if (!validateDisposablePaths(env, bundle, home, workdir, receipt, binary)) {
            fprintf(stderr, "refusing native observation outside fresh standard hosted branch fixture\n");
            return 3;
        }
        NSString *verifiedCommit = env[@"GITHUB_SHA"];
        NSString *verifiedBinaryHash = env[@"PREVIEW_BINARY_SHA256"];
        NSMutableDictionary *report = [@{
            @"schema": @1, @"commit": verifiedCommit, @"binarySha256": verifiedBinaryHash,
            @"quartzSession": @NO, @"quartzWindowList": @NO, @"axTrusted": @(AXIsProcessTrusted()),
            @"launched": @NO, @"processIdentityVerified": @NO, @"windowObserved": @NO,
            @"windowTitleSource": @"none", @"webAreaObserved": @NO,
            @"closeMethod": @"none", @"normalExit": @NO, @"windowDisappeared": @NO,
            @"cleanupTerminateRequested": @NO
        } mutableCopy];
        CFDictionaryRef session = CGSessionCopyCurrentDictionary();
        if (!session) return emit(receipt, report, @"unverified_no_quartz_gui_session", 2);
        report[@"quartzSession"] = @YES;
        CFTypeRef login = CFDictionaryGetValue(session,kCGSessionLoginDoneKey);
        BOOL loginIncomplete = login && CFGetTypeID(login) == CFBooleanGetTypeID() && !CFBooleanGetValue((CFBooleanRef)login);
        CFRelease(session); // do not inspect or report session usernames
        if (loginIncomplete) return emit(receipt, report, @"unverified_no_completed_gui_login", 2);
        if (!windows(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements)) {
            return emit(receipt, report, @"unverified_no_quartz_window_list", 2);
        }
        report[@"quartzWindowList"] = @YES;

        NSTask *child = [NSTask new];
        child.executableURL = binary;
        child.currentDirectoryURL = workdir;
        child.environment = @{
            @"HOME": home.path, @"CFFIXED_USER_HOME": home.path,
            @"TMPDIR": workdir.path, @"PATH": @"/usr/bin:/bin:/usr/sbin:/sbin", @"LANG": @"en_US.UTF-8"
        };
        child.arguments = @[];
        // Real /dev/null file descriptors, rather than NSFileHandle's
        // null placeholder (which is not a usable process descriptor).
        NSFileHandle *discard = [NSFileHandle fileHandleForWritingAtPath:@"/dev/null"];
        NSFileHandle *input = [NSFileHandle fileHandleForReadingAtPath:@"/dev/null"];
        if (!discard || !input) return emit(receipt, report, @"failed_native_stdio_setup", 1);
        child.standardInput = input;
        child.standardOutput = discard;
        child.standardError = discard;
        NSError *launchError = nil;
        if (![child launchAndReturnError:&launchError]) return emit(receipt, report, @"failed_native_launch", 1);
        report[@"launched"] = @YES;
        pid_t pid = child.processIdentifier;
        NSString *status = @"unverified_exact_native_window_not_observed";
        int code = 2;
        NSDictionary *nativeWindow = nil;
        BOOL titleViaAX = NO;
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:45.0];
        while (child.isRunning && before(deadline)) {
            if (exactApp(child, bundle, binary)) {
                report[@"processIdentityVerified"] = @YES;
                nativeWindow = observeWindow(child, &titleViaAX);
                if (nativeWindow) break;
            }
            pump();
        }
        if (nativeWindow && exactApp(child, bundle, binary)) {
            report[@"windowObserved"] = @YES;
            report[@"windowTitleSource"] = titleViaAX ? @"exact_owner_accessibility_title" : @"exact_quartz_title";
            CGWindowID number = [nativeWindow[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            CGRect bounds;
            if (normalBounds(nativeWindow, &bounds)) {
                report[@"windowWidth"] = @(bounds.size.width);
                report[@"windowHeight"] = @(bounds.size.height);
            }
            AXUIElementRef ax = exactAXWindow(pid);
            report[@"webAreaObserved"] = @(observedWebArea(ax));
            // Recheck exact identity and same window ID immediately before
            // window close; no global input or different-window fallback.
            BOOL unused = NO;
            NSDictionary *still = observeWindow(child, &unused);
            BOOL same = still && [still[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == number &&
                exactApp(child, bundle, binary);
            BOOL requested = NO;
            if (same && pressExactClose(ax, pid)) {
                report[@"closeMethod"] = @"exact_window_ax_close";
                requested = YES;
                // AppKit can close its last window while remaining resident.
                // Quit only if this specific window is already proven gone.
                if (!waitExit(child, 8)) {
                    BOOL observable = NO;
                    NSRunningApplication *app = exactApp(child, bundle, binary);
                    if (app && exactWindowGone(pid, number, &observable) && observable && [app terminate]) {
                        report[@"closeMethod"] = @"exact_window_ax_close_then_app_quit";
                    }
                }
            } else if (same) {
                // Normal native quit of the exact app is distinct evidence
                // from a close-button action, never a global hotkey.
                NSRunningApplication *app = exactApp(child, bundle, binary);
                if (app && [app terminate]) {
                    report[@"closeMethod"] = @"exact_app_quit";
                    requested = YES;
                }
            }
            if (ax) CFRelease(ax);
            if (requested && waitExit(child, 15)) {
                BOOL normal = child.terminationReason == NSTaskTerminationReasonExit && child.terminationStatus == 0;
                BOOL observable = NO;
                BOOL gone = exactWindowGone(pid, number, &observable);
                NSDate *disappearanceDeadline = [NSDate dateWithTimeIntervalSinceNow:3.0];
                while ((!observable || !gone) && before(disappearanceDeadline)) {
                    pump();
                    gone = exactWindowGone(pid, number, &observable);
                }
                report[@"normalExit"] = @(normal);
                report[@"windowDisappeared"] = @(gone && observable);
                if (normal && gone && observable) {
                    status = @"verified_exact_window_and_normal_close";
                    code = 0;
                } else {
                    status = normal ? @"unverified_window_disappearance" : @"failed_nonzero_or_signaled_exit";
                    code = normal ? 2 : 1;
                }
            } else {
                status = @"failed_normal_close_or_quit";
                code = 1;
            }
        } else if (!child.isRunning) {
            status = @"failed_exited_before_exact_window";
            code = 1;
        }
        if (child.isRunning) {
            // Cleanup only the still-running directly launched NSTask.
            // Such termination is never counted as graceful window close.
            report[@"cleanupTerminateRequested"] = @YES;
            [child terminate];
            if (!waitExit(child, 3)) {
                status = @"failed_owned_child_cleanup_timeout";
                code = 1;
            }
            if (code == 0) code = 1;
        }
        return emit(receipt, report, status, code);
    }
}
