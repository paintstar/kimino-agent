import {
  KIMINO_SERVICES,
  type Context,
} from '@kimino/core';
import {
  HttpWeixinOfficialTransport,
  WeixinLoginController,
  WeixinOfficialChannelAdapter,
  resolveWeixinSessionFilePath,
  type WeixinLoginStatus,
  type WeixinOfficialTransport,
} from '@kimino/channel-weixin-official';
import { renderQrSvg } from '../qr/qr-svg.js';
import type { WeixinQrHandler } from './types.js';

export interface SanitizedWeixinQrResponse {
  ok: true;
  status: Omit<WeixinLoginStatus, 'qrTerminalAscii'>;
  qrSvg?: string;
}

function stripTerminalAscii(status: WeixinLoginStatus): Omit<WeixinLoginStatus, 'qrTerminalAscii'> {
  const { qrTerminalAscii: _ignored, ...rest } = status;
  return rest;
}

/**
 * Bridges WebUI QR login endpoints (`/api/channels/weixin/qr/start` & `/status`) to either:
 * 1. An injected custom `WeixinQrHandler`
 * 2. The mounted `WeixinOfficialChannelAdapter` on `kimino.channels`
 * 3. A stateful standalone `WeixinLoginController` from `@kimino/channel-weixin-official`
 *
 * Always renders QR codes locally via ISO/IEC 18004 `renderQrSvg` with zero external API calls.
 */
export class WebUiWeixinQrManager {
  private readonly ctx: Context;
  private readonly customHandler?: WeixinQrHandler;
  private readonly customTransport?: WeixinOfficialTransport;
  private readonly onOwnerAuthenticated?: (ownerUserId: string) => void;
  private standaloneController: WeixinLoginController | null = null;
  private standaloneSessionFile: string | null = null;
  private readonly activeAbortControllers = new Set<AbortController>();
  private disposed = false;

  constructor(params: {
    ctx: Context;
    customHandler?: WeixinQrHandler;
    customTransport?: WeixinOfficialTransport;
    onOwnerAuthenticated?: (ownerUserId: string) => void;
  }) {
    this.ctx = params.ctx;
    this.customHandler = params.customHandler;
    this.customTransport = params.customTransport;
    this.onOwnerAuthenticated = params.onOwnerAuthenticated;
  }

  dispose(): void {
    this.disposed = true;
    for (const ac of this.activeAbortControllers) {
      ac.abort(new Error('WebUiWeixinQrManager disposed'));
    }
    this.activeAbortControllers.clear();
    this.standaloneController = null;
  }

  async startQrLogin(): Promise<SanitizedWeixinQrResponse> {
    const ac = this.trackAbortController();
    try {
      let status: WeixinLoginStatus;

      if (this.customHandler) {
        status = await this.customHandler.startQrLogin(ac.signal);
      } else {
        const adapter = this.getMountedWeixinAdapter();
        if (adapter) {
          status = await adapter.requestQrLogin({
            smallQr: false,
            signal: ac.signal,
          });
        } else {
          const controller = await this.ensureStandaloneController();
          status = await controller.requestQrLogin({
            smallQr: false,
            signal: ac.signal,
          });
        }
      }

      return this.formatQrResponse(status);
    } finally {
      this.activeAbortControllers.delete(ac);
    }
  }

  async getQrStatus(options: { poll?: boolean } = {}): Promise<SanitizedWeixinQrResponse> {
    const shouldPoll = options.poll ?? true;
    const ac = this.trackAbortController();
    try {
      let status: WeixinLoginStatus;

      if (this.customHandler) {
        status = await this.customHandler.getQrStatus({
          poll: shouldPoll,
          signal: ac.signal,
        });
      } else {
        const adapter = this.getMountedWeixinAdapter();
        if (adapter) {
          const current = adapter.getLoginStatus();
          if (
            shouldPoll &&
            current.qrcodeId &&
            (current.state === 'qr_pending' || current.state === 'qr_scanned')
          ) {
            status = await adapter.pollQrLoginOnce(ac.signal);
          } else {
            status = current;
          }
        } else {
          const controller = await this.ensureStandaloneController();
          const current = controller.getLoginStatus();
          if (
            shouldPoll &&
            current.qrcodeId &&
            (current.state === 'qr_pending' || current.state === 'qr_scanned')
          ) {
            status = await controller.pollQrLoginOnce(ac.signal);
          } else {
            status = current;
          }
        }
      }

      if (status.state === 'authenticated' && status.ownerUserId) {
        this.syncAuthenticatedOwnerToAllowlist(status.ownerUserId);
      }

      return this.formatQrResponse(status);
    } finally {
      this.activeAbortControllers.delete(ac);
    }
  }

  private formatQrResponse(status: WeixinLoginStatus): SanitizedWeixinQrResponse {
    const cleanStatus = stripTerminalAscii(status);
    const qrSvg =
      cleanStatus.qrContent && cleanStatus.qrContent.trim().length > 0
        ? renderQrSvg(cleanStatus.qrContent.trim(), {
            ariaLabel: '微信扫码登录二维码',
            pixelSize: 260,
          })
        : undefined;

    return {
      ok: true,
      status: cleanStatus,
      ...(qrSvg ? { qrSvg } : {}),
    };
  }

  private getMountedWeixinAdapter(): WeixinOfficialChannelAdapter | undefined {
    const adapter = this.ctx.get(KIMINO_SERVICES.CHANNELS)?.getAdapter('weixin-official');
    return adapter instanceof WeixinOfficialChannelAdapter ? adapter : undefined;
  }

  private async ensureStandaloneController(): Promise<WeixinLoginController> {
    const cfgSvc = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!cfgSvc) {
      throw new Error('kimino.config service is unavailable');
    }
    const cfg = cfgSvc.get();
    const targetSessionFile = resolveWeixinSessionFilePath(cfg);

    if (this.standaloneController && this.standaloneSessionFile === targetSessionFile) {
      return this.standaloneController;
    }

    const controller = new WeixinLoginController({
      sessionFile: targetSessionFile,
      transport: this.customTransport ?? new HttpWeixinOfficialTransport(),
      onAuthenticated: (session) => {
        if (session.ownerUserId && !this.disposed) {
          this.syncAuthenticatedOwnerToAllowlist(session.ownerUserId);
        }
      },
    });
    await controller.initializeFromDisk();
    this.standaloneController = controller;
    this.standaloneSessionFile = targetSessionFile;
    return controller;
  }

  private syncAuthenticatedOwnerToAllowlist(ownerUserId: string): void {
    const channels = this.ctx.get(KIMINO_SERVICES.CHANNELS);
    channels?.allowSender('weixin-official', ownerUserId);
    this.onOwnerAuthenticated?.(ownerUserId);

    const cfgSvc = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (cfgSvc?.getConfigPath()) {
      const existing = cfgSvc.get().channels.weixinOfficial.allowedSenderIds;
      if (!existing.includes(ownerUserId)) {
        try {
          cfgSvc.updateYamlPatch({
            channels: {
              weixinOfficial: {
                allowedSenderIds: [...existing, ownerUserId],
              },
            },
          });
          channels?.allowSender('weixin-official', ownerUserId);
        } catch {
          // Non-fatal if config file is read-only
        }
      }
    }
  }

  private trackAbortController(): AbortController {
    const ac = new AbortController();
    if (this.disposed) {
      ac.abort(new Error('WebUiWeixinQrManager already disposed'));
    } else {
      this.activeAbortControllers.add(ac);
    }
    return ac;
  }
}
