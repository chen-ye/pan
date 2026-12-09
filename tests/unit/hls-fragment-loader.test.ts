import { describe, expect, it } from "vitest";
import type {
  FragmentLoaderContext,
  HlsConfig,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderResponse,
  LoaderStats,
} from "hls.js";
import {
  CoalescingFragmentSession,
  extractTimescale,
  type PlaylistFragmentLike,
  sanitizeFragment,
} from "../../frontend/src/utils/hls-fragment-loader.ts";

function makeMp4Box(tag: string, payload: Uint8Array): Uint8Array {
  const box = new Uint8Array(8 + payload.length);
  const view = new DataView(box.buffer);
  view.setUint32(0, box.length);
  for (let i = 0; i < 4; i++) {
    box[4 + i] = tag.charCodeAt(i);
  }
  box.set(payload, 8);
  return box;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const totalLength = arrays.reduce((sum, item) => sum + item.byteLength, 0);
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const item of arrays) {
    out.set(item, offset);
    offset += item.byteLength;
  }
  return out;
}

function buildInitSegmentWithTimescale(timescale: number): Uint8Array {
  const ftyp = makeMp4Box(
    "ftyp",
    new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]),
  );
  // mdhd version 0: ver(1) + flags(3) + creation(4) + mod(4) + timescale(4) + duration(4) + pad(4)
  const mdhdPayload = new Uint8Array(24);
  new DataView(mdhdPayload.buffer).setUint32(12, timescale);
  const mdhd = makeMp4Box("mdhd", mdhdPayload);
  const moov = makeMp4Box("moov", mdhd);
  return concatBytes(ftyp, moov);
}

function buildRawFragmentWithAudioAndBaseOffset(
  markerByte: number,
  mdatPayloadLength = 32,
): Uint8Array {
  // mfhd: ver/flags(4) + seq(4)
  const mfhdPayload = new Uint8Array(8);
  new DataView(mfhdPayload.buffer).setUint32(4, 1);
  const mfhd = makeMp4Box("mfhd", mfhdPayload);

  // Video traf (track_id = 1) with forbidden base-data-offset (flag 0x000001) and trun without data-offset
  const videoTfhdPayload = new Uint8Array(16); // ver(1)+flags(3)+track_id(4)+base_data_offset(8)
  videoTfhdPayload[3] = 0x01; // base-data-offset-present
  const videoTfhdView = new DataView(videoTfhdPayload.buffer);
  videoTfhdView.setUint32(4, 1); // track 1
  videoTfhdView.setBigUint64(8, 999999n);
  const videoTfhd = makeMp4Box("tfhd", videoTfhdPayload);

  const videoTrunPayload = new Uint8Array(12); // ver(1)+flags(3)+sample_count(4)+sample_size(4)
  videoTrunPayload[2] = 0x02; // sample-size-present (0x000200), no data-offset-present
  const videoTrunView = new DataView(videoTrunPayload.buffer);
  videoTrunView.setUint32(4, 1);
  videoTrunView.setUint32(8, mdatPayloadLength);
  const videoTrun = makeMp4Box("trun", videoTrunPayload);
  const videoTraf = makeMp4Box("traf", concatBytes(videoTfhd, videoTrun));

  // Audio traf (track_id = 2) that must be stripped
  const audioTfhdPayload = new Uint8Array(8);
  new DataView(audioTfhdPayload.buffer).setUint32(4, 2);
  const audioTfhd = makeMp4Box("tfhd", audioTfhdPayload);
  const audioTraf = makeMp4Box("traf", audioTfhd);

  const moof = makeMp4Box("moof", concatBytes(mfhd, videoTraf, audioTraf));
  const mdatPayload = new Uint8Array(mdatPayloadLength);
  mdatPayload.fill(markerByte);
  const mdat = makeMp4Box("mdat", mdatPayload);

  return concatBytes(moof, mdat);
}

function makeLoaderConfig(timeoutMs = 5000): LoaderConfiguration {
  return {
    loadPolicy: {
      maxTimeToFirstByteMs: timeoutMs,
      maxLoadTimeMs: timeoutMs,
      timeoutRetry: null,
      errorRetry: null,
    },
    timeout: timeoutMs,
    maxRetry: 0,
    retryDelay: 0,
    maxRetryDelay: 0,
  };
}

function makeFragmentContext(
  frag: PlaylistFragmentLike,
  level = 0,
): FragmentLoaderContext {
  return {
    url: frag.url,
    responseType: "arraybuffer",
    type: "media-fragment" as FragmentLoaderContext["type"],
    rangeStart: frag.byteRangeStartOffset,
    rangeEnd: frag.byteRangeEndOffset,
    frag: {
      sn: frag.sn,
      start: frag.start,
      level,
    } as FragmentLoaderContext["frag"],
    part: null,
  };
}

function invokeLoader(
  session: CoalescingFragmentSession,
  context: FragmentLoaderContext,
  timeoutMs = 5000,
): {
  promise: Promise<{ response: LoaderResponse; stats: LoaderStats }>;
  abort: () => void;
} {
  const LoaderClass = session.createLoaderClass();
  const loader = new LoaderClass({} as HlsConfig);
  let abortFn = () => loader.abort();

  const promise = new Promise<{ response: LoaderResponse; stats: LoaderStats }>(
    (resolve, reject) => {
      const callbacks: LoaderCallbacks<FragmentLoaderContext> = {
        onSuccess: (response, stats) => resolve({ response, stats }),
        onError: (error) =>
          reject(Object.assign(new Error(error.text), { code: error.code })),
        onTimeout: () => reject(new Error("Timeout")),
        onAbort: () => reject(Object.assign(new Error("Aborted"), { aborted: true })),
      };
      loader.load(context, makeLoaderConfig(timeoutMs), callbacks);
      abortFn = () => loader.abort();
    },
  );

  return { promise, abort: () => abortFn() };
}

describe("CoalescingFragmentSession & fMP4 sanitization", () => {
  it("resolves frag[0] as soon as its bytes arrive on a ReadableStream without waiting for the rest of the coalesced window", async () => {
    const rawFragments = [0, 1, 2, 3].map((idx) =>
      buildRawFragmentWithAudioAndBaseOffset(0x10 + idx, 24),
    );
    const playlist: PlaylistFragmentLike[] = [];
    let cursor = 500;
    for (let i = 0; i < rawFragments.length; i++) {
      const length = rawFragments[i].byteLength;
      playlist.push({
        sn: i,
        start: i * 2,
        url: "/videos/clip.mp4",
        byteRangeStartOffset: cursor,
        byteRangeEndOffset: cursor + length,
      });
      cursor += length;
    }

    const requestedRanges: string[] = [];
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;

    const session = new CoalescingFragmentSession({
      getFragments: () => playlist,
      maxFragmentsPerWindow: 4,
      pipelineThresholdFragments: 1,
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        requestedRanges.push(headers["Range"]);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });
        return new Response(stream, { status: 206 });
      },
    });

    const load0 = invokeLoader(session, makeFragmentContext(playlist[0]));
    // Yield microtasks so fetch starts
    await Promise.resolve();
    await Promise.resolve();

    const totalEndInclusive = playlist[3].byteRangeEndOffset! - 1;
    expect(requestedRanges).toEqual([`bytes=500-${totalEndInclusive}`]);
    expect(streamController).not.toBeNull();

    // Push ONLY frag[0] plus 10 bytes of frag[1]; keep stream open!
    streamController!.enqueue(
      concatBytes(rawFragments[0], rawFragments[1].subarray(0, 10)),
    );

    const result0 = await load0.promise;
    const sanitized0 = new Uint8Array(result0.response.data as ArrayBuffer);
    // Verify mdat marker byte matches frag[0] even while frag[1..3] are still streaming
    expect(sanitized0[sanitized0.length - 1]).toBe(0x10);
    expect(requestedRanges.length).toBe(1);

    // Finish streaming remaining fragments in small uneven chunks
    const remainingBytes = concatBytes(
      rawFragments[1].subarray(10),
      rawFragments[2],
      rawFragments[3],
    );
    for (let pos = 0; pos < remainingBytes.byteLength; pos += 17) {
      streamController!.enqueue(remainingBytes.subarray(pos, pos + 17));
    }
    streamController!.close();

    // Subsequent fragments 1..3 resolve from cache with zero additional HTTP requests
    for (let sn = 1; sn <= 3; sn++) {
      const res = await invokeLoader(
        session,
        makeFragmentContext(playlist[sn]),
      ).promise;
      const bytes = new Uint8Array(res.response.data as ArrayBuffer);
      expect(bytes[bytes.length - 1]).toBe(0x10 + sn);
    }
    expect(requestedRanges.length).toBe(1);
    expect(session.currentCachedBytes).toBe(0);
  });

  it("pipelines the next coalesced window once remaining prefetched segments drop below threshold", async () => {
    const rawFragments = Array.from({ length: 8 }, (_, idx) =>
      buildRawFragmentWithAudioAndBaseOffset(0x30 + idx, 16),
    );
    const fullFile = concatBytes(...rawFragments);
    const playlist: PlaylistFragmentLike[] = [];
    let offset = 0;
    for (let i = 0; i < rawFragments.length; i++) {
      const length = rawFragments[i].byteLength;
      playlist.push({
        sn: i,
        start: i,
        url: "/videos/pipeline.mp4",
        byteRangeStartOffset: offset,
        byteRangeEndOffset: offset + length,
      });
      offset += length;
    }

    const requestedRanges: string[] = [];
    const session = new CoalescingFragmentSession({
      getFragments: () => playlist,
      maxFragmentsPerWindow: 4,
      pipelineThresholdFragments: 2,
      maxConcurrentWindows: 2,
      fetchImpl: async (_input, init) => {
        const rangeHeader = (init?.headers as Record<string, string>)["Range"];
        requestedRanges.push(rangeHeader);
        const match = rangeHeader.match(/bytes=(\d+)-(\d+)/)!;
        const start = Number(match[1]);
        const endInclusive = Number(match[2]);
        const slice = fullFile.slice(start, endInclusive + 1);
        return new Response(slice, { status: 206 });
      },
    });

    // Request sn=0 -> fetches Window 1 (sn 0..3); 3 segments ahead >= threshold(2), so Window 2 not started yet
    await invokeLoader(session, makeFragmentContext(playlist[0])).promise;
    expect(requestedRanges.length).toBe(1);

    // Request sn=1 -> 2 segments ahead (sn 2, 3) >= threshold(2), still 1 request
    await invokeLoader(session, makeFragmentContext(playlist[1])).promise;
    expect(requestedRanges.length).toBe(1);

    // Request sn=2 -> only 1 segment ahead (sn 3) < threshold(2) -> proactively pipelines Window 2 (sn 4..7)!
    await invokeLoader(session, makeFragmentContext(playlist[2])).promise;
    expect(requestedRanges.length).toBe(2);
    expect(requestedRanges[1]).toBe(
      `bytes=${playlist[4].byteRangeStartOffset}-${playlist[7].byteRangeEndOffset! - 1}`,
    );

    // Consuming sn=3..7 requires zero extra HTTP requests
    for (let sn = 3; sn < 8; sn++) {
      const res = await invokeLoader(
        session,
        makeFragmentContext(playlist[sn]),
      ).promise;
      const bytes = new Uint8Array(res.response.data as ArrayBuffer);
      expect(bytes[bytes.length - 1]).toBe(0x30 + sn);
    }
    expect(requestedRanges.length).toBe(2);
  });

  it("respects maxBytesPerWindow and stops coalescing across non-contiguous byte gaps", async () => {
    const fragBytes = buildRawFragmentWithAudioAndBaseOffset(0x55, 40);
    const fragLen = fragBytes.byteLength;

    // Gap of 100 bytes between sn=1 and sn=2
    const playlist: PlaylistFragmentLike[] = [
      { sn: 0, start: 0, url: "/videos/gap.mp4", byteRangeStartOffset: 0, byteRangeEndOffset: fragLen },
      { sn: 1, start: 1, url: "/videos/gap.mp4", byteRangeStartOffset: fragLen, byteRangeEndOffset: fragLen * 2 },
      { sn: 2, start: 2, url: "/videos/gap.mp4", byteRangeStartOffset: fragLen * 2 + 100, byteRangeEndOffset: fragLen * 3 + 100 },
    ];

    const requestedRanges: string[] = [];
    const session = new CoalescingFragmentSession({
      getFragments: () => playlist,
      maxFragmentsPerWindow: 10,
      maxBytesPerWindow: fragLen * 10,
      pipelineThresholdFragments: 0,
      fetchImpl: async (_input, init) => {
        const rangeHeader = (init?.headers as Record<string, string>)["Range"];
        requestedRanges.push(rangeHeader);
        const match = rangeHeader.match(/bytes=(\d+)-(\d+)/)!;
        const count = Math.round((Number(match[2]) - Number(match[1]) + 1) / fragLen);
        return new Response(
          concatBytes(...Array.from({ length: count }, () => fragBytes)),
          { status: 206 },
        );
      },
    });

    await invokeLoader(session, makeFragmentContext(playlist[0])).promise;
    // Must stop at sn=1 due to byte gap before sn=2
    expect(requestedRanges).toEqual([`bytes=0-${fragLen * 2 - 1}`]);
  });

  it("aborts stale in-flight stream on distant seek while serving short in-window skips from cache", async () => {
    const fragBytes = buildRawFragmentWithAudioAndBaseOffset(0x77, 20);
    const fragLen = fragBytes.byteLength;
    const playlist: PlaylistFragmentLike[] = Array.from({ length: 20 }, (_, idx) => ({
      sn: idx,
      start: idx,
      url: "/videos/seek.mp4",
      byteRangeStartOffset: idx * fragLen,
      byteRangeEndOffset: (idx + 1) * fragLen,
    }));

    const signals: AbortSignal[] = [];
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];

    const session = new CoalescingFragmentSession({
      getFragments: () => playlist,
      maxFragmentsPerWindow: 5,
      pipelineThresholdFragments: 0,
      fetchImpl: async (_input, init) => {
        signals.push(init!.signal!);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
          },
        });
        return new Response(stream, { status: 206 });
      },
    });

    // Start Window 1 (sn 0..4) and deliver sn 0..2, leaving sn 3..4 in-flight
    const load0 = invokeLoader(session, makeFragmentContext(playlist[0]));
    await Promise.resolve();
    await Promise.resolve();
    controllers[0].enqueue(concatBytes(fragBytes, fragBytes, fragBytes));
    await load0.promise;
    expect(signals[0].aborted).toBe(false);

    // Short forward skip to sn=2 hits cached data from Window 1 without aborting
    await invokeLoader(session, makeFragmentContext(playlist[2])).promise;
    expect(signals[0].aborted).toBe(false);
    expect(signals.length).toBe(1);

    // Distant seek to sn=15 aborts Window 1 and opens a fresh stream at sn=15..19
    const load15 = invokeLoader(session, makeFragmentContext(playlist[15]));
    await Promise.resolve();
    await Promise.resolve();
    expect(signals[0].aborted).toBe(true);
    expect(signals.length).toBe(2);

    // Deliver sn=15 while keeping sn=16..19 open on the stream, then verify destroy() aborts the active stream
    controllers[1].enqueue(fragBytes);
    await load15.promise;
    expect(signals[1].aborted).toBe(false);

    session.destroy();
    expect(signals[1].aborted).toBe(true);
    expect(session.currentCachedBytes).toBe(0);
  });

  it("waits for in-flight initSegment timescale before sanitizing frag[0] and produces MSE-compliant moof", async () => {
    const customTimescale = 90000;
    const initBytes = buildInitSegmentWithTimescale(customTimescale);
    expect(extractTimescale(initBytes)).toBe(customTimescale);

    const rawFrag = buildRawFragmentWithAudioAndBaseOffset(0xab, 16);
    const playlist: PlaylistFragmentLike[] = [
      {
        sn: 0,
        start: 4.0,
        url: "/videos/race.mp4",
        byteRangeStartOffset: 200,
        byteRangeEndOffset: 200 + rawFrag.byteLength,
      },
    ];

    let resolveInitFetch!: (res: Response) => void;
    const session = new CoalescingFragmentSession({
      getFragments: () => playlist,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/api/videos/init")) {
          return await new Promise<Response>((resolve) => {
            resolveInitFetch = resolve;
          });
        }
        return new Response(rawFrag, { status: 206 });
      },
    });

    const initContext: FragmentLoaderContext = {
      url: "/api/videos/init?path=race.mp4",
      responseType: "arraybuffer",
      type: "media-fragment" as FragmentLoaderContext["type"],
      frag: { sn: "initSegment", start: 0, level: 0 } as FragmentLoaderContext["frag"],
      part: null,
    };

    // Start initSegment and frag[0] concurrently; frag[0] finishes network first!
    const initLoad = invokeLoader(session, initContext);
    const fragLoad = invokeLoader(session, makeFragmentContext(playlist[0]));

    await Promise.resolve();
    await Promise.resolve();

    // Now resolve initSegment with timescale=90000
    resolveInitFetch(new Response(initBytes, { status: 200 }));

    await initLoad.promise;
    const fragResult = await fragLoad.promise;
    const sanitized = new Uint8Array(fragResult.response.data as ArrayBuffer);

    // Inspect sanitized moof: audio traf stripped, default-base-is-moof set, tfdt = 4.0 * 90000 = 360000
    const view = new DataView(sanitized.buffer, sanitized.byteOffset, sanitized.byteLength);
    const moofSize = view.getUint32(0);
    expect(String.fromCharCode(...sanitized.subarray(4, 8))).toBe("moof");

    let trafCount = 0;
    let decodedTfdt: bigint | null = null;
    let tfhdFlags = 0;
    let trunDataOffset = 0;

    for (let pos = 8; pos + 8 <= moofSize; ) {
      const size = view.getUint32(pos);
      const tag = String.fromCharCode(...sanitized.subarray(pos + 4, pos + 8));
      if (tag === "traf") {
        trafCount++;
        for (let inner = pos + 8; inner + 8 <= pos + size; ) {
          const childSize = view.getUint32(inner);
          const childTag = String.fromCharCode(...sanitized.subarray(inner + 4, inner + 8));
          if (childTag === "tfhd") {
            tfhdFlags =
              (sanitized[inner + 9] << 16) |
              (sanitized[inner + 10] << 8) |
              sanitized[inner + 11];
          } else if (childTag === "tfdt") {
            decodedTfdt = view.getBigUint64(inner + 12);
          } else if (childTag === "trun") {
            trunDataOffset = view.getInt32(inner + 16);
          }
          inner += childSize;
        }
      }
      pos += size;
    }

    expect(trafCount).toBe(1);
    expect(tfhdFlags & 0x000001).toBe(0); // base-data-offset stripped
    expect(tfhdFlags & 0x020000).toBe(0x020000); // default-base-is-moof set
    expect(decodedTfdt).toBe(360000n); // 4.0s * 90000 timescale
    expect(trunDataOffset).toBe(moofSize + 8); // start of mdat payload

    // Direct sanitizeFragment call is idempotent on non-moof buffers
    const untouched = new Uint8Array([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]);
    expect(sanitizeFragment(untouched, 0, 90000)).toBe(untouched);
  });

  it("propagates HTTP 404 status codes to onError for non-fMP4 fallback", async () => {
    const playlist: PlaylistFragmentLike[] = [
      { sn: 0, start: 0, url: "/videos/missing.mp4", byteRangeStartOffset: 0, byteRangeEndOffset: 100 },
    ];
    const session = new CoalescingFragmentSession({
      getFragments: () => playlist,
      fetchImpl: async () => new Response("Not Found", { status: 404, statusText: "Not Found" }),
    });

    await expect(
      invokeLoader(session, makeFragmentContext(playlist[0])).promise,
    ).rejects.toMatchObject({ code: 404 });
  });
});
