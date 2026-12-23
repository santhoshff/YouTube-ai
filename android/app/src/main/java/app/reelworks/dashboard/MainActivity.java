package app.reelworks.dashboard;

import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            // Clear HTTP cache on launch so live web updates load immediately while keeping localStorage login intact
            webView.clearCache(true);
            WebSettings settings = webView.getSettings();
            if (settings != null) {
                settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
            }
            webView.addJavascriptInterface(new ReelworksNative(webView), "ReelworksNative");
        }
    }

    private class ReelworksNative {
        private final WebView webView;

        ReelworksNative(WebView webView) {
            this.webView = webView;
        }

        @JavascriptInterface
        public String version() {
            return "1.1";
        }

        @JavascriptInterface
        public void clearCacheAndReload() {
            runOnUiThread(() -> {
                webView.clearCache(true);
                webView.reload();
            });
        }
    }
}
