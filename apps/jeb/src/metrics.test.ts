import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { listenHealth } from "./health.js";
import { metrics, MetricsService } from "./metrics.js";

describe("public metrics surface (oracle hygiene)", () => {
  it("exposes security events only as an unlabeled total", async () => {
    const m = new MetricsService();
    m.incrementSecurityEvent("env_secret");
    m.incrementSecurityEvent("env_secret");
    m.incrementSecurityEvent("key_material");
    const pub = await m.getPublicMetrics();
    expect(pub).not.toContain('rule="');
    expect(pub).toMatch(/^jeb_security_events_total 3$/m);
    expect(pub).toContain("# TYPE jeb_security_events_total counter");
  });

  it("keeps the per-rule breakdown on the internal exposition", async () => {
    const m = new MetricsService();
    m.incrementSecurityEvent("env_secret");
    const internal = await m.getMetrics();
    expect(internal).toContain('jeb_security_events_total{rule="env_secret"} 1');
  });

  it("reports a zero total when no security events fired", async () => {
    const m = new MetricsService();
    const pub = await m.getPublicMetrics();
    expect(pub).toMatch(/^jeb_security_events_total 0$/m);
  });

  it("counts bounded image pipeline outcomes", async () => {
    const m = new MetricsService();
    m.incrementImageEvent("discovery", "loaded");
    m.incrementImageEvent("reservation", "denied");
    const metrics = await m.getMetrics();
    expect(metrics).toContain('jeb_image_events_total{stage="discovery",outcome="loaded"} 1');
    expect(metrics).toContain('jeb_image_events_total{stage="reservation",outcome="denied"} 1');
  });
});

describe("Prometheus scrape contract", () => {
  it("preserves the Node and process metric families on both surfaces", async () => {
    // Runtime values and active resource labels depend on the process at scrape time.
    const expected = [
      "process_cpu_user_seconds_total counter",
      "process_cpu_system_seconds_total counter",
      "process_cpu_seconds_total counter",
      "process_start_time_seconds gauge",
      "process_resident_memory_bytes gauge",
      "nodejs_eventloop_lag_seconds gauge",
      "nodejs_eventloop_lag_min_seconds gauge",
      "nodejs_eventloop_lag_max_seconds gauge",
      "nodejs_eventloop_lag_mean_seconds gauge",
      "nodejs_eventloop_lag_stddev_seconds gauge",
      "nodejs_eventloop_lag_p50_seconds gauge",
      "nodejs_eventloop_lag_p90_seconds gauge",
      "nodejs_eventloop_lag_p99_seconds gauge",
      "nodejs_active_resources gauge",
      "nodejs_active_resources_total gauge",
      "nodejs_active_handles gauge",
      "nodejs_active_handles_total gauge",
      "nodejs_active_requests gauge",
      "nodejs_active_requests_total gauge",
      "nodejs_heap_size_total_bytes gauge",
      "nodejs_heap_size_used_bytes gauge",
      "nodejs_external_memory_bytes gauge",
      "nodejs_heap_space_size_total_bytes gauge",
      "nodejs_heap_space_size_used_bytes gauge",
      "nodejs_heap_space_size_available_bytes gauge",
      "nodejs_version_info gauge",
      "nodejs_gc_duration_seconds histogram",
    ];
    if (process.platform === "linux") {
      expected.push(
        "process_virtual_memory_bytes gauge",
        "process_heap_bytes gauge",
        "process_open_fds gauge",
        "process_max_fds gauge",
      );
    }
    const service = new MetricsService();
    for (const body of [await service.getMetrics(), await service.getPublicMetrics()]) {
      const types = body.split("\n").filter((line) => line.startsWith("# TYPE ") && !line.startsWith("# TYPE jeb_"));
      expect(types.sort()).toEqual(expected.map((metric) => "# TYPE " + metric).sort());
    }
  });

  it("serves the same Jeb counters, labels and histogram on repeated HTTP scrapes", async () => {
    const server = listenHealth("ingest", 0, () => null);
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const scrape = async () => {
        const response = await fetch("http://127.0.0.1:" + address.port + "/metrics");
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4");
        const body = await response.text();
        expect(body).not.toMatch(/rule=|env_secret|key_material/);
        return body.split("\n").filter((line) => /^(# (HELP|TYPE) )?jeb_/.test(line));
      };

      const empty = await scrape();
      expect(empty.filter((line) => line.startsWith("jeb_"))).toEqual([
        "jeb_publisher_auth_failed_total 0",
        "jeb_security_events_total 0",
      ]);

      metrics.incrementMentions("received");
      metrics.incrementMentions("received");
      metrics.incrementActions("answer", "ok");
      metrics.incrementReplies("answer");
      metrics.incrementAuthFailed();
      metrics.incrementSecurityEvent("env_secret");
      metrics.incrementSecurityEvent("key_material");
      metrics.incrementImageEvent("discovery", "loaded");
      metrics.incrementModelAnswer('a"b\\c\nd', "primary");
      metrics.incrementModelFallback("timeout");

      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(1000).mockReturnValueOnce(1500);
      try {
        const finish = metrics.startActionTimer("answer");
        finish();
      } finally {
        clock.mockRestore();
      }

      const expected = [
        "# HELP jeb_mentions_total Mentions processed",
        "# TYPE jeb_mentions_total counter",
        'jeb_mentions_total{status="received"} 2',
        "# HELP jeb_actions_total Actions executed",
        "# TYPE jeb_actions_total counter",
        'jeb_actions_total{action="answer",status="ok"} 1',
        "# HELP jeb_replies_total Replies published",
        "# TYPE jeb_replies_total counter",
        'jeb_replies_total{action="answer"} 1',
        "# HELP jeb_action_duration_seconds Action execution time",
        "# TYPE jeb_action_duration_seconds histogram",
        'jeb_action_duration_seconds_bucket{le="0.1",action="answer"} 0',
        'jeb_action_duration_seconds_bucket{le="0.5",action="answer"} 1',
        'jeb_action_duration_seconds_bucket{le="1",action="answer"} 1',
        'jeb_action_duration_seconds_bucket{le="2",action="answer"} 1',
        'jeb_action_duration_seconds_bucket{le="5",action="answer"} 1',
        'jeb_action_duration_seconds_bucket{le="10",action="answer"} 1',
        'jeb_action_duration_seconds_bucket{le="30",action="answer"} 1',
        'jeb_action_duration_seconds_bucket{le="+Inf",action="answer"} 1',
        'jeb_action_duration_seconds_sum{action="answer"} 0.5',
        'jeb_action_duration_seconds_count{action="answer"} 1',
        "# HELP jeb_publisher_auth_failed_total Publisher auth failures after re-signin",
        "# TYPE jeb_publisher_auth_failed_total counter",
        "jeb_publisher_auth_failed_total 1",
        "# HELP jeb_security_events_total Secret-scrubber and extraction-guard detections (rule id only, never matched text)",
        "# TYPE jeb_security_events_total counter",
        "jeb_security_events_total 2",
        "# HELP jeb_image_events_total Bounded image-pipeline events by stage and outcome",
        "# TYPE jeb_image_events_total counter",
        'jeb_image_events_total{stage="discovery",outcome="loaded"} 1',
        "# HELP jeb_model_answers_total Model calls answered, by model and role (primary or fallback)",
        "# TYPE jeb_model_answers_total counter",
        'jeb_model_answers_total{model="a\\"b\\\\c\\nd",role="primary"} 1',
        "# HELP jeb_model_fallbacks_total Primary model calls retried on the fallback model, by reason",
        "# TYPE jeb_model_fallbacks_total counter",
        'jeb_model_fallbacks_total{reason="timeout"} 1',
      ];
      expect(await scrape()).toEqual(expected);
      expect(await scrape()).toEqual(expected);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
