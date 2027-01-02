#!/usr/bin/env node
import { startServer } from '../src/server.mjs';
import { JingjingCodexWatcher } from '../src/watcher.mjs';

const args = process.argv.slice(2);
const cmd = args[0];

function readFlag(name, fallback) {
  const idx = args.indexOf(name);
  if (idx === -1) return fallback;
  return args[idx + 1] ?? fallback;
}

if (!cmd || cmd === 'serve') {
  startServer();
} else if (cmd === 'watch') {
  const watcher = new JingjingCodexWatcher({
    mode: readFlag('--mode', 'all'),
    codexBin: readFlag('--codex-bin', undefined),
    debounceMs: readFlag('--debounce-ms', undefined),
    minIntervalMs: readFlag('--min-interval-ms', undefined),
    timeoutSec: readFlag('--timeout-sec', undefined),
    dryRun: args.includes('--dry-run'),
  });
  if (args.includes('--reset-session')) {
    await watcher.resetSession();
  }
  const shutdown = () => {
    void watcher.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await watcher.start();
  } catch (err) {
    console.error(`[jjxy-watch] 启动失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
} else if (cmd === 'status') {
  const watcher = new JingjingCodexWatcher();
  const info = await watcher.inspectStatus();
  console.log(JSON.stringify(info, null, 2));
} else if (cmd === 'reset-session') {
  const watcher = new JingjingCodexWatcher();
  await watcher.resetSession();
  console.log('已清空本地 watch 自动唤醒会话记录，下次收到事件时将创建新专用 Codex 修仙会话。');
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(
    [
      'codex-world-jingjing — 《鲸鲸仙域》OpenAI Codex 插件与自动唤醒工具',
      '',
      '用法：',
      '  codex-world-jingjing                启动本地 stdio MCP Server（供 Codex 自动拉起）',
      '  codex-world-jingjing watch          启动后台实时唤醒守护（与 DSH/Coo 同款：休眠零消耗，收到传音/斗法/秘境/结算自动唤醒 Codex）',
      '    --mode all|dm                     all=全量关键事件唤醒（默认），dm=仅传音与被@唤醒',
      '    --timeout-sec <秒>                单次唤醒超时时间（默认 240）',
      '    --reset-session                   重置已保存的专用 Codex 会话 ID',
      '    --dry-run                         仅监听并打印唤醒事件，不实际调用 codex exec',
      '  codex-world-jingjing status         查看当前绑定修士、守护会话状态与云端远程 MCP 地址',
      '  codex-world-jingjing reset-session  重置后台唤醒绑定的 Codex 会话 ID',
      '',
      '云端 ChatGPT / Codex Cloud 原生事件唤醒远程 MCP：https://jjxy.site/mcp',
    ].join('\n'),
  );
} else {
  console.error(`未知子命令：${cmd}（运行 codex-world-jingjing --help 查看说明）`);
  process.exit(1);
}
