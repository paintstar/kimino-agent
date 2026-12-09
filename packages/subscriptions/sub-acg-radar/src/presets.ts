import type { AcgGameId, KiminoConfig } from '@kimino/core';
import type { AcgGamePreset } from './types.js';

export const BUILTIN_ACG_GAME_PRESETS: Readonly<Record<AcgGameId, AcgGamePreset>> = {
  wuthering_waves: {
    game: 'wuthering_waves',
    displayName: '鸣潮',
    currencyName: '星声',
    bilibiliUid: '1955897084',
    communitySource: 'kurobbs',
    officialSourcesLabel: '库洛街区 / B站鸣潮官号 / 先约电台',
    rssRoutes: ['/bilibili/user/dynamic/1955897084', '/kurobbs/ww/news'],
    aliases: ['鸣潮', 'Wuthering Waves', '库洛街区', '先约电台', '漂泊者'],
  },
  genshin: {
    game: 'genshin',
    displayName: '原神',
    currencyName: '原石',
    bilibiliUid: '401742377',
    communitySource: 'miyoushe',
    officialSourcesLabel: '米游社原神官方 / B站原神官号',
    rssRoutes: ['/bilibili/user/dynamic/401742377', '/mihoyo/bbs/official/2'],
    aliases: ['原神', 'Genshin Impact', '旅行者', '提瓦特', '派蒙'],
  },
  zzz: {
    game: 'zzz',
    displayName: '绝区零',
    currencyName: '菲林',
    bilibiliUid: '1636034895',
    communitySource: 'miyoushe',
    officialSourcesLabel: '米游社绝区零官方 / B站绝区零官号',
    rssRoutes: ['/bilibili/user/dynamic/1636034895', '/mihoyo/bbs/official/8'],
    aliases: ['绝区零', 'Zenless Zone Zero', 'ZZZ', '绳匠', '新艾利都', '邦布'],
  },
  hsr: {
    game: 'hsr',
    displayName: '崩坏：星穹铁道',
    currencyName: '星琼',
    bilibiliUid: '1340190821',
    communitySource: 'miyoushe',
    officialSourcesLabel: '米游社星穹铁道官方 / B站星穹铁道官号',
    rssRoutes: ['/bilibili/user/dynamic/1340190821', '/mihoyo/bbs/official/6'],
    aliases: ['崩坏：星穹铁道', '星穹铁道', '星铁', 'Honkai: Star Rail', '开拓者', '帕姆'],
  },
  other: {
    game: 'other',
    displayName: 'ACG 情报',
    currencyName: '兑换码奖励',
    bilibiliUid: '',
    communitySource: 'custom',
    officialSourcesLabel: '自定义官方动态源',
    rssRoutes: [],
    aliases: [],
  },
};

export function resolveGamePreset(
  game: AcgGameId,
  config?: KiminoConfig,
): AcgGamePreset {
  const base = BUILTIN_ACG_GAME_PRESETS[game] ?? BUILTIN_ACG_GAME_PRESETS.other;
  const configured = config?.acgRadar.games.find((g) => g.game === game);
  if (!configured) {
    return base;
  }

  return {
    ...base,
    displayName: configured.displayName || base.displayName,
    currencyName: configured.currencyName || base.currencyName,
    bilibiliUid: configured.bilibiliUid || base.bilibiliUid,
    communitySource: configured.communitySource ?? base.communitySource,
    rssRoutes: configured.rssRoutes.length > 0 ? configured.rssRoutes : base.rssRoutes,
  };
}
