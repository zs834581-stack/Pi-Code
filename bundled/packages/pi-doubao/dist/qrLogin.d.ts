/**
 * qrLogin.ts — 豆包网页版 QR 扫码登录（纯 HTTP，无需浏览器）
 * 复刻 doubao2api/doubao2api/qr_login.py：
 *   1. GET / 拿 passport_csrf_token cookie
 *   2. GET /passport/web/get_qrcode/?next=<doubao>&aid=497858 → token + QR PNG
 *   3. 轮询 /passport/web/check_qrconnect/?token=... → new/scanned/confirmed
 *   4. confirmed 后跟随 redirect_url → 提取 sessionid + 全量 cookie
 *
 * 登录态是字节 passport cookie（sessionid 等），后续由 Playwright 浏览器
 * 维持登录并算 a_bogus 签名（见 browser.ts）。
 */
import type { Cookies } from "./cookie.js";
export declare const AID = "497858";
export interface QrResult {
    cookies: Cookies;
    sessionid: string;
    deviceParams: {
        fp: string;
        device_id: string;
        web_id: string;
    };
    error?: string;
}
export type QrStatusCb = (status: string, msg: string) => void;
/** 每次登录生成新设备指纹，避免继承旧会话风控分 */
export declare function generateDeviceParams(): {
    fp: string;
    device_id: string;
    web_id: string;
};
/** 完整 QR 登录流程 */
export declare function qrLogin(onStatus: QrStatusCb): Promise<QrResult>;
