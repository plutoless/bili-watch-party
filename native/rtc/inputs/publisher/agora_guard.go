package main

// Evidence specific to the pinned v2.4.20/ARM64 encoded-video binding.
// Generic injected SDK returns do not acquire this classification.
func pinnedAgoraVideoGuard(code int) sdkVideoGuard {
	switch code {
	case -2000:
		return sdkConnectionGuard
	case -1:
		return sdkNullArgumentGuard
	default:
		return ""
	}
}
