import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.tripatlas.app',
  appName: 'TripAtlas',
  webDir: 'dist',
  // 关闭 Capacitor 桥接日志：debug 模式默认会打印插件方法参数与返回值，
  // 其中包含安全存储写入的 API Key 等敏感凭据。
  loggingBehavior: 'none',
  server: {
    androidScheme: 'https',
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
