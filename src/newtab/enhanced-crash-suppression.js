/**
 * Enhanced Crash Suppression System
 * 
 * This script aggressively suppresses Chrome Summarizer API crash messages
 * from multiple sources including browser internals.
 */

// IMMEDIATE and AGGRESSIVE crash suppression
(function () {
    globalThis.TabtopiaLogger.debug("🚫 Initializing ENHANCED crash suppression...");

    let suppressionCount = 0;

    // Store original methods immediately
    const originalWarn = console.warn;
    const originalError = console.error;
    const originalLog = console.log;
    const originalInfo = console.info;

    // Target crash message patterns
    const crashPatterns = [
        "The model process crashed too many times for this version.",
        "The model process crashed too many times",
        "model process crashed too many times",
        "crashed too many times for this version",
        "crashed too many times"
    ];

    function isCrashMessage(message) {
        const msg = String(message).toLowerCase();
        const isMatch = crashPatterns.some(pattern => msg.includes(pattern.toLowerCase()));
        if (isMatch) {
            globalThis.TabtopiaLogger.debug("🔍 [DEBUG] Crash message detected:", message);
        }
        return isMatch;
    }

    function suppressMessage(args) {
        const message = args.join(" ");
        if (isCrashMessage(message)) {
            suppressionCount++;
            if (suppressionCount === 1) {
                globalThis.TabtopiaLogger.warn("🚫 [ENHANCED SUPPRESSION] Chrome Summarizer crash detected - suppressing messages");
            }
            return true; // Suppressed
        }
        return false; // Not suppressed
    }

    // Override ALL console methods with NUCLEAR suppression
    console.warn = function (...args) {
        if (!suppressMessage(args)) {
            originalWarn.apply(console, args);
        }
    };

    console.error = function (...args) {
        if (!suppressMessage(args)) {
            originalError.apply(console, args);
        }
    };

    console.log = function (...args) {
        if (!suppressMessage(args)) {
            originalLog.apply(console, args);
        }
    };

    console.info = function (...args) {
        if (!suppressMessage(args)) {
            originalInfo.apply(console, args);
        }
    };

    // NUCLEAR OPTION: Override console object entirely for crash messages
    const originalConsole = window.console;
    const consoleProxy = new Proxy(originalConsole, {
        get(target, prop) {
            if (["warn", "error", "log", "info"].includes(prop)) {
                return function (...args) {
                    if (!suppressMessage(args)) {
                        return target[prop].apply(target, args);
                    }
                };
            }
            return target[prop];
        }
    });

    // Replace the console object
    Object.defineProperty(window, "console", {
        value: consoleProxy,
        writable: false,
        configurable: true
    });

    // Intercept error events at window level
    window.addEventListener("error", function (event) {
        if (event.message && isCrashMessage(event.message)) {
            suppressionCount++;
            if (suppressionCount === 1) {
                globalThis.TabtopiaLogger.debug("🚫 [ENHANCED SUPPRESSION] Window error event suppressed");
            }
            event.preventDefault();
            event.stopPropagation();
            return false;
        }
    }, true); // Use capture phase

    // Intercept unhandled promise rejections
    window.addEventListener("unhandledrejection", function (event) {
        if (event.reason && isCrashMessage(String(event.reason))) {
            suppressionCount++;
            if (suppressionCount === 1) {
                globalThis.TabtopiaLogger.debug("🚫 [ENHANCED SUPPRESSION] Promise rejection suppressed");
            }
            event.preventDefault();
            return false;
        }
    });

    // Try to intercept Chrome's internal logging (experimental)
    if (typeof chrome !== "undefined" && chrome.runtime) {
        // Override potential Chrome internal logging
        const originalSendMessage = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = function (...args) {
            try {
                if (args.length > 0 && typeof args[0] === "object" && args[0].message) {
                    if (isCrashMessage(args[0].message)) {
                        suppressionCount++;
                        globalThis.TabtopiaLogger.debug("🚫 [ENHANCED SUPPRESSION] Chrome runtime message suppressed");
                        return;
                    }
                }
            } catch (e) {
                // Ignore errors in message inspection
            }
            return originalSendMessage.apply(this, args);
        };
    }

    // Global error handler as last resort
    const originalOnError = window.onerror;
    window.onerror = function (message, source, lineno, colno, error) {
        if (message && isCrashMessage(message)) {
            suppressionCount++;
            if (suppressionCount === 1) {
                globalThis.TabtopiaLogger.debug("🚫 [ENHANCED SUPPRESSION] Global error handler suppressed crash");
            }
            return true; // Prevent default error handling
        }
        if (originalOnError) {
            return originalOnError.call(this, message, source, lineno, colno, error);
        }
        return false;
    };

    // Make global state available
    window.enhancedCrashSuppression = {
        suppressionCount: () => suppressionCount,
        reset: () => {
            suppressionCount = 0;
            globalThis.TabtopiaLogger.debug("🔄 Enhanced crash suppression reset");
        }
    };

    globalThis.TabtopiaLogger.debug("✅ ENHANCED crash suppression active - monitoring all channels");

    // Additional debugging: Log when we detect potential Summarizer API access
    let originalSummarizer = window.Summarizer;
    Object.defineProperty(window, "Summarizer", {
        get() {
            if (originalSummarizer) {
                globalThis.TabtopiaLogger.debug("🔍 [DEBUG] Summarizer API accessed");
            }
            return originalSummarizer;
        },
        set(value) {
            globalThis.TabtopiaLogger.debug("🔍 [DEBUG] Summarizer API set to:", value);
            originalSummarizer = value;
        }
    });

    // Monitor for any AI-related property access
    if (window.ai) {
        globalThis.TabtopiaLogger.debug("🔍 [DEBUG] window.ai detected at startup");
    }

    // Log page load timing
    globalThis.TabtopiaLogger.debug("🔍 [DEBUG] Enhanced crash suppression loaded at:", new Date().toISOString());
})();
