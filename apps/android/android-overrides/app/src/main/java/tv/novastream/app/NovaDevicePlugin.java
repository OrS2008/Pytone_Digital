package tv.novastream.app;

import android.app.Activity;
import android.content.Context;
import android.media.AudioManager;
import android.provider.Settings;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Screen brightness and media volume for the player's swipe gestures
 * (web side: apps/web/src/lib/playerLevels.ts).
 *
 * Brightness is set on this app's window only (no WRITE_SETTINGS
 * permission, the system setting is untouched) and handed back to the
 * system with value -1 when the player closes. Volume is the system
 * media stream, so the hardware buttons and our swipe agree.
 */
@CapacitorPlugin(name = "NovaDevice")
public class NovaDevicePlugin extends Plugin {

    private AudioManager audio() {
        return (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
    }

    @PluginMethod
    public void getLevels(PluginCall call) {
        Activity a = getActivity();
        float b = a.getWindow().getAttributes().screenBrightness;
        if (b < 0) {
            int sys = Settings.System.getInt(a.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, 128);
            b = Math.min(1f, Math.max(0f, sys / 255f));
        }
        AudioManager am = audio();
        int max = Math.max(1, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
        JSObject r = new JSObject();
        r.put("brightness", b);
        r.put("volume", am.getStreamVolume(AudioManager.STREAM_MUSIC) / (float) max);
        call.resolve(r);
    }

    @PluginMethod
    public void setBrightness(PluginCall call) {
        Double v = call.getDouble("value");
        if (v == null) { call.reject("value required"); return; }
        final float value = v < 0 ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                                  : (float) Math.min(1.0, Math.max(0.01, v));
        final Activity a = getActivity();
        a.runOnUiThread(() -> {
            WindowManager.LayoutParams lp = a.getWindow().getAttributes();
            lp.screenBrightness = value;
            a.getWindow().setAttributes(lp);
        });
        call.resolve();
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        Double v = call.getDouble("value");
        if (v == null) { call.reject("value required"); return; }
        AudioManager am = audio();
        int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        int idx = (int) Math.round(Math.min(1.0, Math.max(0.0, v)) * max);
        try {
            am.setStreamVolume(AudioManager.STREAM_MUSIC, idx, 0);   // our own on-screen indicator, no system panel
        } catch (SecurityException e) {
            // Do Not Disturb policy can refuse changes; report, don't crash.
            call.reject("volume change not allowed");
            return;
        }
        call.resolve();
    }
}
