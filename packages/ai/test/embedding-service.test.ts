import { afterEach, describe, expect, it } from 'vitest';
import { KIMINO_SERVICES, KiminoHost } from '@kimino/core';
import {
  AiPlugin,
  EmbeddingError,
  cosineSimilarity,
  embedTextLocalMultilingual,
  type FetchLike,
} from '../src/index.js';

function vectorL2Norm(vec: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

describe('EmbeddingService (kimino.embedding)', () => {
  const activeHosts: KiminoHost[] = [];

  afterEach(async () => {
    for (const host of activeHosts.splice(0)) {
      await host.stop();
    }
  });

  it('produces exact configured dimensions, unit L2 norms, and deterministic vectors offline without API keys', async () => {
    for (const dims of [128, 384, 1024]) {
      const host = new KiminoHost({
        configOptions: {
          configObject: {
            embedding: {
              mode: 'local_first',
              dimensions: dims,
            },
          },
          env: {},
        },
      });
      activeHosts.push(host);

      await host.registerPlugin(AiPlugin, { env: {} });
      const embedding = host.ctx.get(KIMINO_SERVICES.EMBEDDING)!;

      expect(embedding.dimensions).toBe(dims);
      expect(await embedding.embedBatch([])).toEqual([]);

      const v1 = await embedding.embed('Kimino 在本地知识库中整理每日灵感笔记');
      const v2 = await embedding.embed('Kimino 在本地知识库中整理每日灵感笔记');
      const vEmpty = await embedding.embed('   ');

      expect(v1).toBeInstanceOf(Float32Array);
      expect(v1.length).toBe(dims);
      expect(vectorL2Norm(v1)).toBeCloseTo(1.0, 5);
      expect(Array.from(v1)).toEqual(Array.from(v2));

      expect(vEmpty.length).toBe(dims);
      expect(vectorL2Norm(vEmpty)).toBe(0);
      expect(host.health.getHealth(KIMINO_SERVICES.EMBEDDING)?.state).toBe('healthy');
    }
  });

  it('ranks semantically/lexically related Chinese, English, and mixed CJK-English texts higher by cosine similarity', () => {
    const dims = 1024;

    // 1. Chinese similarity ranking
    const zhQuery = embedTextLocalMultilingual('鸣潮 2.1 前瞻直播 300 星声兑换码提醒', dims);
    const zhRelevant = embedTextLocalMultilingual('鸣潮新版本前瞻直播福利星声兑换码汇总', dims);
    const zhUnrelatedA = embedTextLocalMultilingual('下周三下午三点飞书日历产品评审会议', dims);
    const zhUnrelatedB = embedTextLocalMultilingual('每月云端服务器订阅账单自动续费预警', dims);

    const zhSimRel = cosineSimilarity(zhQuery, zhRelevant);
    const zhSimUnrelA = cosineSimilarity(zhQuery, zhUnrelatedA);
    const zhSimUnrelB = cosineSimilarity(zhQuery, zhUnrelatedB);

    expect(zhSimRel).toBeGreaterThan(0.35);
    expect(zhSimRel).toBeGreaterThan(zhSimUnrelA + 0.25);
    expect(zhSimRel).toBeGreaterThan(zhSimUnrelB + 0.25);

    // 2. English similarity ranking (with morphological inflections)
    const enQuery = embedTextLocalMultilingual(
      'CalDAV calendar meeting schedule conflict detection',
      dims,
    );
    const enRelevant = embedTextLocalMultilingual(
      'Detecting scheduling conflicts across CalDAV calendar meetings',
      dims,
    );
    const enUnrelatedA = embedTextLocalMultilingual(
      'Transcode Ogg Opus voice audio files using ffmpeg subprocess',
      dims,
    );
    const enUnrelatedB = embedTextLocalMultilingual(
      'Git worktree isolation for autonomous coding tasks',
      dims,
    );

    const enSimRel = cosineSimilarity(enQuery, enRelevant);
    const enSimUnrelA = cosineSimilarity(enQuery, enUnrelatedA);
    const enSimUnrelB = cosineSimilarity(enQuery, enUnrelatedB);

    expect(enSimRel).toBeGreaterThan(0.4);
    expect(enSimRel).toBeGreaterThan(enSimUnrelA + 0.25);
    expect(enSimRel).toBeGreaterThan(enSimUnrelB + 0.25);

    // 3. Mixed CJK + technical identifier ranking
    const mixQuery = embedTextLocalMultilingual(
      '使用 sqlite-vec 检索 Obsidian 知识库向量笔记',
      dims,
    );
    const mixRelevant = embedTextLocalMultilingual(
      'Obsidian 知识库增量索引与 sqlite-vec 混合向量检索',
      dims,
    );
    const mixUnrelated = embedTextLocalMultilingual(
      '微信个人助手扫码登录长轮询状态同步',
      dims,
    );

    expect(cosineSimilarity(mixQuery, mixRelevant)).toBeGreaterThan(
      cosineSimilarity(mixQuery, mixUnrelated) + 0.25,
    );
  });

  it('chunks HTTP /v1/embeddings batches, reorders out-of-order indices, and auto-downgrades to offline vectorizer on cloud failure', async () => {
    const calls: Array<{ url: string; auth: string | null; input: string[] }> = [];
    let failCloud = false;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        input: string[];
        dimensions: number;
      };
      calls.push({
        url,
        auth: headers.get('authorization'),
        input: body.input,
      });

      if (failCloud) {
        return new Response(JSON.stringify({ error: { message: 'Upstream rate limit 429' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Return reverse-ordered indices to verify index sorting
      const data = body.input
        .map((text, idx) => ({
          index: idx,
          embedding: [text.length, idx + 1, 0.5, 0.25],
        }))
        .reverse();

      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          embedding: {
            mode: 'local_first',
            dimensions: 4,
            local: {
              model: 'BAAI/bge-m3',
              modelDir: '/tmp/non-existent-kimino-emb-models',
              batchSize: 2,
            },
            cloudFallback: {
              enabled: true,
              provider: 'siliconflow',
              model: 'BAAI/bge-m3',
              apiKeyEnv: 'SILICONFLOW_API_KEY',
              baseUrl: 'https://api.siliconflow.cn/v1',
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      env: { SILICONFLOW_API_KEY: 'sf-test-token' },
      fetchFn: mockFetch,
    });

    const embedding = host.ctx.get(KIMINO_SERVICES.EMBEDDING)!;

    // 5 items with batchSize=2 -> 3 HTTP batch requests (2 + 2 + 1)
    const batchVectors = await embedding.embedBatch(['a', 'bb', 'ccc', 'dddd', 'eeeee']);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe('https://api.siliconflow.cn/v1/embeddings');
    expect(calls[0]?.auth).toBe('Bearer sf-test-token');
    expect(calls.map((c) => c.input)).toEqual([['a', 'bb'], ['ccc', 'dddd'], ['eeeee']]);

    expect(batchVectors).toHaveLength(5);
    for (const vec of batchVectors) {
      expect(vec.length).toBe(4);
      expect(vectorL2Norm(vec)).toBeCloseTo(1.0, 5);
    }
    // Verify item 0 corresponds to 'a' (length 1, idx+1=1) and item 1 to 'bb' (length 2, idx+1=2)
    expect(batchVectors[0]![0]).toBeCloseTo(batchVectors[0]![1]!, 5);
    expect(batchVectors[1]![0]).toBeCloseTo(batchVectors[1]![1]!, 5);
    expect(host.health.getHealth(KIMINO_SERVICES.EMBEDDING)?.state).toBe('healthy');

    // Simulate cloud outage -> auto-downgrades to offline multilingual vectorizer & marks degraded
    failCloud = true;
    const degradedVec = await embedding.embed('云端接口异常时自动降级到本地离线特征向量');
    expect(degradedVec).toBeInstanceOf(Float32Array);
    expect(degradedVec.length).toBe(4);
    expect(vectorL2Norm(degradedVec)).toBeCloseTo(1.0, 5);

    const healthAfterFailure = host.health.getHealth(KIMINO_SERVICES.EMBEDDING);
    expect(healthAfterFailure?.state).toBe('degraded');
    expect(healthAfterFailure?.lastError).toContain('429');
  });

  it('rejects with EmbeddingError in strict cloud_only mode when cloud endpoint fails', async () => {
    const host = new KiminoHost({
      configOptions: {
        configObject: {
          embedding: {
            mode: 'cloud_only',
            dimensions: 8,
            cloudFallback: {
              enabled: true,
              provider: 'openai',
              model: 'text-embedding-3-small',
              apiKeyEnv: 'OPENAI_API_KEY',
              baseUrl: 'https://emb.example.com/v1',
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      env: { OPENAI_API_KEY: 'sk-test' },
      fetchFn: async () => new Response('Internal Server Error', { status: 500 }),
    });

    const embedding = host.ctx.get(KIMINO_SERVICES.EMBEDDING)!;
    await expect(embedding.embed('strict cloud test')).rejects.toThrowError(EmbeddingError);
    expect(host.health.getHealth(KIMINO_SERVICES.EMBEDDING)?.state).toBe('degraded');
  });
});
