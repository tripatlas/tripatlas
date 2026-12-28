package com.tripatlas.app;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import androidx.activity.EdgeToEdge;
import androidx.core.splashscreen.SplashScreen;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private volatile boolean launchReady = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen splashScreen = SplashScreen.installSplashScreen(this);
        splashScreen.setKeepOnScreenCondition(() -> !launchReady);
        new Handler(Looper.getMainLooper()).postDelayed(() -> launchReady = true, 10_000L);
        registerPlugin(TriAtlasSqlitePlugin.class);
        registerPlugin(TriAtlasSecurePlugin.class);
        registerPlugin(TriAtlasPlatformPlugin.class);
        registerPlugin(TriAtlasFilesPlugin.class);
        registerPlugin(TriAtlasHttpPlugin.class);
        registerPlugin(TriAtlasSyncHttpPlugin.class);
        registerPlugin(TriAtlasUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
        getBridge().getWebView().setBackgroundColor(getColor(R.color.appBackground));
        EdgeToEdge.enable(this);
    }

    public void markLaunchReady() {
        launchReady = true;
    }
}
