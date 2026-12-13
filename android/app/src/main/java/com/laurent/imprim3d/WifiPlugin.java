package com.laurent.imprim3d;

import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Wi-Fi du téléphone avant un envoi à OctoPrint (réseau local) :
 * status() = Wi-Fi connecté ? VPN actif ? Wi-Fi allumé ?
 * openPanel() = panneau Wi-Fi d'Android (Android 10+ : une app ne peut plus
 * allumer le Wi-Fi elle-même, l'utilisateur l'active dans le panneau).
 */
@CapacitorPlugin(name = "WifiPlugin")
public class WifiPlugin extends Plugin {

    @PluginMethod
    public void status(PluginCall call) {
        boolean wifi = false, vpn = false, enabled = false;
        try {
            ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (Network n : cm.getAllNetworks()) {
                    NetworkCapabilities c = cm.getNetworkCapabilities(n);
                    if (c == null) continue;
                    if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) wifi = true;
                    if (c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) vpn = true;
                }
            }
            WifiManager wm = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            enabled = wm != null && wm.isWifiEnabled();
        } catch (Exception e) {
            call.reject("Wi-Fi : " + e.getMessage());
            return;
        }
        JSObject r = new JSObject();
        r.put("wifi", wifi);
        r.put("vpn", vpn);
        r.put("enabled", enabled);
        call.resolve(r);
    }

    @PluginMethod
    public void openPanel(PluginCall call) {
        Intent i = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
            ? new Intent(Settings.Panel.ACTION_WIFI)
            : new Intent(Settings.ACTION_WIFI_SETTINGS);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(i);
        } catch (Exception e) {
            try {
                Intent j = new Intent(Settings.ACTION_WIFI_SETTINGS);
                j.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(j);
            } catch (Exception e2) {
                call.reject("Réglages Wi-Fi introuvables");
                return;
            }
        }
        call.resolve();
    }
}
