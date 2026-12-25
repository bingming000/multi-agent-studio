'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const MAX_DIR_ITEMS = 200;
const MAX_READ_LINES = 300;
const MAX_READ_BYTES = 24 * 1024;
const MAX_CMD_OUTPUT_BYTES = 12 * 1024;
const CMD_TIMEOUT_MS = 20000;

function resolveSafePath(rootDir, relPath = '.') {
  if (!rootDir || !String(rootDir).trim()) {
    throw new Error('未设置工作区根目录');
  }
  const absRoot = path.resolve(rootDir);
  const target = path.resolve(absRoot, String(relPath || '.'));
  const rel = path.relative(absRoot, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界拒绝访问: ${relPath}`);
  }
  return target;
}

function truncateText(str, maxBytes) {
  const s = String(str || '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  return s.slice(0, maxBytes) + '\n... [输出已截断]';
}

async function executeWorkspaceTool({ rootDir, tool, args = {} }) {
  const absRoot = path.resolve(rootDir);
  switch (tool) {
    case 'list_dir': {
      const targetDir = resolveSafePath(absRoot, args.path || '.');
      if (!fs.existsSync(targetDir)) {
        throw new Error(`目录不存在: ${args.path || '.'}`);
      }
      const entries = fs.readdirSync(targetDir, { withFileTypes: true }).slice(0, MAX_DIR_ITEMS);
      const items = entries.map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file'
      }));
      return {
        ok: true,
        summary: `列出 ${items.length} 项 (${args.path || '.'})`,
        output: JSON.stringify(items, null, 2)
      };
    }

    case 'read_file': {
      const filePath = resolveSafePath(absRoot, args.path);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`文件不存在: ${args.path}`);
      }
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine || 1));
      const end = Math.min(lines.length, Number(args.endLine || (start + MAX_READ_LINES - 1)));
      const sliced = lines.slice(start - 1, Math.min(end, start - 1 + MAX_READ_LINES))
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n');
      return {
        ok: true,
        summary: `读取 ${args.path} (L${start}-L${Math.min(end, start + MAX_READ_LINES - 1)}/${lines.length})`,
        output: truncateText(sliced, MAX_READ_BYTES)
      };
    }

    case 'write_file': {
      const filePath = resolveSafePath(absRoot, args.path);
      const content = String(args.content ?? '');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, 'utf8');
      return {
        ok: true,
        summary: `写入文件 ${args.path} (${Buffer.byteLength(content, 'utf8')} bytes)`,
        output: `已写入 ${args.path}`
      };
    }

    case 'edit_file': {
      const filePath = resolveSafePath(absRoot, args.path);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`文件不存在: ${args.path}`);
      }
      const original = fs.readFileSync(filePath, 'utf8');
      const target = String(args.target ?? '');
      const replacement = String(args.replacement ?? '');
      if (!target || !original.includes(target)) {
        throw new Error(`在 ${args.path} 中未找到要替换的目标片段`);
      }
      const updated = original.replace(target, replacement);
      fs.writeFileSync(filePath, updated, 'utf8');
      return {
        ok: true,
        summary: `修改文件 ${args.path}`,
        output: `已成功替换 ${args.path} 中的目标片段`
      };
    }

    case 'run_command': {
      const command = String(args.command || '').trim();
      if (!command) throw new Error('command 不能为空');
      return new Promise((resolve) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-Command', command],
          { cwd: absRoot, timeout: CMD_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
            if (err) {
              resolve({
                ok: false,
                summary: `命令退出异常: ${command.slice(0, 60)}`,
                output: truncateText(combined || err.message, MAX_CMD_OUTPUT_BYTES)
              });
            } else {
              resolve({
                ok: true,
                summary: `命令执行成功: ${command.slice(0, 60)}`,
                output: truncateText(combined || '(无输出)', MAX_CMD_OUTPUT_BYTES)
              });
            }
          }
        );
      });
    }

    default:
      throw new Error(`未知的工作区工具: ${tool}`);
  }
}

function buildToolPreview(tool, args = {}) {
  switch (tool) {
    case 'write_file':
      return `写入文件: ${args.path}\n\n${String(args.content || '').slice(0, 600)}`;
    case 'edit_file':
      return `编辑文件: ${args.path}\n--- 原内容 ---\n${String(args.target || '').slice(0, 300)}\n+++ 新内容 +++\n${String(args.replacement || '').slice(0, 300)}`;
    case 'run_command':
      return `执行 PowerShell 命令:\n${String(args.command || '')}`;
    default:
      return `${tool}: ${JSON.stringify(args)}`;
  }
}

class ApprovalManager {
  constructor(emitFn) {
    this.emitFn = emitFn;
    this.pending = new Map();
  }

  requestApproval({ runId, sessionId, agentId, agentName, tool, args, signal }) {
    const id = `appr-${crypto.randomUUID().slice(0, 8)}`;
    const record = {
      id,
      runId,
      sessionId,
      agentId,
      agentName,
      tool,
      args,
      preview: buildToolPreview(tool, args),
      createdAt: Date.now()
    };

    return new Promise((resolve) => {
      const cleanup = () => {
        this.pending.delete(id);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        cleanup();
        resolve({ approved: false, note: '任务已停止' });
      };

      if (signal) {
        if (signal.aborted) {
          resolve({ approved: false, note: '任务已停止' });
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        record,
        resolve: (approved, note = '') => {
          cleanup();
          resolve({ approved: Boolean(approved), note: String(note || '') });
        }
      });

      if (this.emitFn) {
        this.emitFn('approval_required', record);
      }
    });
  }

  resolveApproval(approvalId, approved, note = '') {
    const item = this.pending.get(approvalId);
    if (!item) return false;
    item.resolve(approved, note);
    if (this.emitFn) {
      this.emitFn('approval_resolved', {
        id: approvalId,
        runId: item.record.runId,
        approved: Boolean(approved),
        note: String(note || '')
      });
    }
    return true;
  }

  listPending() {
    return Array.from(this.pending.values()).map((x) => x.record);
  }
}

module.exports = {
  MUTATING_TOOLS,
  resolveSafePath,
  executeWorkspaceTool,
  buildToolPreview,
  ApprovalManager
};
