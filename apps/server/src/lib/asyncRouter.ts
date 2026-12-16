/**
 * 异步路由处理函数的错误传递（Express 4 的已知缺口）。
 *
 * 【问题】Express 4 **不会**捕获 async 路由处理函数的 rejection ——
 * handler 里 `throw` 一个 `AppError` 时，响应永远不会发出，
 * 客户端只能等到超时（表现为「接口随机卡死 30s」），错误还会变成 unhandledRejection。
 *
 * 【解法】在应用装配时统一给路由层打补丁：把返回 Promise 的 handler 的
 * rejection 转交给 `next(error)`，从而进入 `middleware/errorHandler` 的统一错误映射。
 *
 * 【为什么用打补丁而不是逐个 `asyncHandler` 包裹】
 * - 逐个包裹需要改 ~60 处路由，**漏一处就是一个线上挂起**；
 * - 打补丁是**一次性**的、对未来新增路由同样生效；
 * - 同步 handler 不受影响（返回 undefined，不触发 catch）。
 *
 * 【补丁必须打在正确的对象上 —— 这是本文件最容易踩的坑】
 * Express 4 的方法挂载方式**不是** `Object.create(...)` 那套：
 *
 * | 对象 | HTTP 方法挂在哪 | 打补丁的正确目标 |
 * |---|---|---|
 * | `express.Router`（导出函数） | `Router.get/post/...` 是**导出函数自身的属性**；路由实例通过原型链继承它们 | `express.Router` 本身 |
 * | `express.application`（模块对象） | `app.get/post/...` 是**模块自身的属性**；`express` 创建实例时用 `mixin` **拷贝**成实例的自有属性 | `express.application` 本身（且必须在 `express` 之前打） |
 *
 * `Router.prototype` 与 `Object.getPrototypeOf(app)` 都是**空对象** ——
 * 往它们身上打补丁是**静默无效**的（不报错，但 async 异常照样挂起）。
 * 因此本文件只认上面两个目标，并在 `installAsyncHandlerSupport` 里显式断言补丁已生效。
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

/** 被包装的 handler 类型。 */
type AnyHandler = (...args: unknown[]) => unknown;

/** 需要打补丁的 HTTP 方法。 */
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all', 'use'] as const;

/** 判断一个值是否是 Promise（thenable）。 */
function isThenable(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * 包装单个 handler：若它返回 Promise，则把 rejection 转交给 `next`。
 *
 * 错误处理中间件（4 个参数）**不包装** —— 它的 rejection 本来就不该被转交。
 */
function wrapHandler(handler: AnyHandler): AnyHandler {
  if (handler.length >= 4) return handler;
  // Express Router 实例**不能包装**：Express 的 `app.use` 靠 `fn.handle` 判断
  // 「这是被挂载的子应用」，并用 `req.next` 做嵌套还原。包一层会丢掉 `.handle`，
  // 改变挂载语义。这里显式放行。
  if (typeof (handler as { handle?: unknown }).handle === 'function') return handler;
  return function wrapped(this: unknown, ...args: unknown[]) {
    const next = args[2] as NextFunction | undefined;
    const result = handler.apply(this, args) as Promise<unknown> | undefined;
    if (isThenable(result)) {
      result.catch((error: unknown) => {
        if (typeof next === 'function') {
          next(error);
          return;
        }
        // 没有 next 可用时**不静默吞掉** —— 重新抛出让它变成 unhandledRejection，
        // 让问题在测试与监控里显形，而不是悄悄消失。
        throw error;
      });
    }
    return result;
  };
}

/** 给某个对象上的路由方法打补丁。 */
function patchPrototype(target: object): void {
  const proto = target as Record<string, AnyHandler | undefined>;
  for (const method of METHODS) {
    const original = proto[method];
    if (typeof original !== 'function' || (original as { __asyncPatched?: boolean }).__asyncPatched) continue;
    const patched = function patchedMethod(this: unknown, ...args: unknown[]) {
      // 包装**全部**函数参数（不只最后一个）：
      // `router.get(path, auth, guard, handler)` 里 `auth` / `guard` 同样是 async 中间件，
      // 只包最后一个的话，中间件自身的 rejection 仍会变成 unhandledRejection。
      for (let index = 0; index < args.length; index += 1) {
        const candidate = args[index];
        if (typeof candidate === 'function') {
          args[index] = wrapHandler(candidate as AnyHandler);
        }
      }
      return (original as AnyHandler).apply(this, args);
    };
    (patched as { __asyncPatched?: boolean }).__asyncPatched = true;
    proto[method] = patched;
  }
}

/**
 * 安装异步错误传递支持（**必须在创建任何 Router / app 之前调用**）。
 *
 * 幂等：重复调用不会重复包装。
 */
export function installAsyncHandlerSupport(): void {
  // ① 路由层：`express.Router` 导出函数自身的属性才是路由实例真正继承到的方法。
  patchPrototype(express.Router);
  // ② 应用层：`express.application` 模块的属性会被 `mixin` 拷贝成 app 实例的自有属性，
  // 所以必须在 `express` 创建实例**之前**打好。
  patchPrototype(express.application);
}

/**
 * 校验异步错误补丁是否**确实生效**。
 *
 * 【为什么需要】补丁打错对象时**不会报错**，只是静默失效 ——
 * 于是「接口随机卡死 30s」这类问题极难定位。这里把「补丁是否装上了」
 * 变成一个**可断言的事实**，供回归测试使用。
 *
 * @returns 补丁已生效则返回 `true`。
 */
export function isAsyncHandlerSupportInstalled(): boolean {
  const routerGet = (express.Router as unknown as Record<string, { __asyncPatched?: boolean }>).get;
  const appGet = (express.application as unknown as Record<string, { __asyncPatched?: boolean }>).get;
  return routerGet?.__asyncPatched === true && appGet?.__asyncPatched === true;
}

/** 显式包装异步 handler（供个别需要显式标注的场景使用）。 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}
