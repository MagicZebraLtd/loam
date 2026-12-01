# Retaking the website's screenshots

All screenshots in `public/shots/` are real: the web client running against a seeded node, and the
Android app running on an emulator. Retake them when the UI changes.

## Web client (`phone-*`, `desktop-*`, light and dark)

```bash
pnpm build                                  # the server and client dist/ the demo node runs
node apps/site/scripts/screenshots.mjs      # or name views: ... phone-dm desktop-admin
```

`demo-network.mjs` starts a throwaway node ("Valley Gathering"), fills it through the public API, spreads
the message times over an afternoon ending at 5:42 pm, and `screenshots.mjs` photographs it with the
installed Google Chrome. Avatar seeds are picked for friendly faces; see the comments in
`demo-network.mjs`.

## Android app (`android-*`)

Uses an emulator (Android Studio's "Medium Phone API 35" works) and `android.mjs`, which taps on-screen
text and saves WebP screenshots scaled to 720 px wide.

```bash
EMU=~/Library/Android/sdk/emulator/emulator ADB=~/Library/Android/sdk/platform-tools/adb
$EMU -avd Medium_Phone_API_35 -no-window -no-audio -no-boot-anim -no-snapshot &
$ADB devices                         # the emulator's serial: emulator-5554 unless another one is running
export ANDROID_SERIAL=emulator-5554  # put the serial you saw here. Every adb call, and android.mjs, then
                                     # reaches only that emulator, never another one or a plugged-in phone
$ADB wait-for-device
$ADB shell svc wifi enable         # the emulator's Wi-Fi can be off, and then the status bar has no Wi-Fi icon
LOAM_ALLOW_DEBUG_SIGNING=1 pnpm --filter app apk --debug-signed && $ADB install -r apps/app/loam-host.apk
$ADB shell pm clear com.loamnet.app

# A clean status bar: 5:42, full battery, no notification icons.
$ADB shell settings put global sysui_demo_allowed 1
for args in "enter" "clock -e hhmm 1742" "battery -e level 100 -e plugged false" \
            "network -e wifi show -e level 4 -e mobile hide" "notifications -e visible false"; do
  $ADB shell am broadcast -a com.android.systemui.demo -e command $args
done

a() { node apps/site/scripts/android.mjs "$@"; }   # a dump | a tap <text> | a shot <name>
$ADB shell monkey -p com.loamnet.app -c android.intent.category.LAUNCHER 1
a shot android-setup-language && a tap English
a shot android-setup-type && a tap Community
# The name: tap the field, select all, type, close the keyboard, then Next.
$ADB shell input tap 540 568; $ADB shell input keycombination 113 29; $ADB shell input keyevent 67
$ADB shell input text "Valley%sGathering"; $ADB shell input keyevent 111
a tap Next && a shot android-setup-connect                      # Hotspot still selected, host notice visible
a tap Wi-Fi && a tap "I understand. Start the network"          # the emulator has no hotspot
# Allow notifications when asked ("Allow"), then:
a shot android-share-wifi
$ADB shell input swipe 540 1900 540 600 300 && a tap "Start display mode"
# Dismiss Android's "App is pinned" sheet: tap "Got it" at (860, 2307) (uiautomator doesn't list it), wait
# for its toast to fade, then:
a shot android-display-wifi
$ADB shell input swipe 540 2233 540 2233 2600                   # hold to leave display mode
$ADB shell input swipe 540 1900 540 500 300 && a tap "Show a link code"
# Set the demo clock to the device's real time (`$ADB shell date +%H%M`) first, so the code's expiry
# matches it; set it back to 1742 afterwards.
a shot android-link
a tap Close && a tap Done && a tap "Open menu" && a tap "Emergency reset"
# Emergency reset is in the host menu on every network. Its screen is the shot:
a shot android-reset
```

For the `-dark` versions run the same steps after `$ADB shell cmd uimode night yes` (clear the app's data
first, and switch modes before launching: a running app doesn't always repaint). If the Wi-Fi icon drops
out of the status bar, re-send `network -e wifi show -e level 4 -e fully true`, and re-send
`notifications -e visible false` if app icons appear (a new notification brings them back); do both just
before each shot. (The display-mode screen has no status bar at all.)

## Share image

`og-image.mjs` renders `og-image.html` (through `pnpm --filter site dev`) to `public/og-image.png`.
