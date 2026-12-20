package com.tripatlas.app;

import android.os.Bundle;

import androidx.activity.EdgeToEdge;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(TriAtlasSqlitePlugin.class);
        registerPlugin(TriAtlasSecurePlugin.class);
        registerPlugin(TriAtlasPlatformPlugin.class);
        registerPlugin(TriAtlasFilesPlugin.class);
        registerPlugin(TriAtlasHttpPlugin.class);
        registerPlugin(TriAtlasSyncHttpPlugin.class);
        registerPlugin(TriAtlasUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
