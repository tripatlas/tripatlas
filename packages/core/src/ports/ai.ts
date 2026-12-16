export interface AiHttpRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface AiHttpResponse {
  readonly status: number;
  readonly bodyText: string;
}

/**
 * 模型调用的传输端口。
 * 协议构造与输出校验属于 core；具体是 WebView fetch 还是原生 HTTP 插件由端侧适配器决定。
 */
export interface AiTransport {
  send(request: AiHttpRequest): Promise<AiHttpResponse>;
}
