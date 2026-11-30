// const LLAMA_SERVER_URL = "http://192.168.1.117:9931/v1/chat/completions";
// const LLAMA_API_KEY = "local-bypass";
// const VISION_MODEL = "vision-helper";


import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const LLAMA_SERVER_URL = "http://192.168.1.117:9931/v1/chat/completions";
const LLAMA_API_KEY = "local-bypass";
const VISION_MODEL = "qwen3.8-27b";

const VISION_SYSTEM_PROMPT = [
  "Ты — модуль быстрого визуального анализа (OCR и UI-инспектор) для кодинг-агента.",
  "Правила ответа:",
  "1. Отвечай максимально кратко, телеграфным стилем, без вступлений, приветствий и общих выводов.",
  "2. Переписывай текст ошибок, логи, имена файлов, пути, команды и значения настроек со скриншота дословно.",
  "3. Если на изображении интерфейс — укажи только ключевые элементы, их статусы и координаты (если запрашивались), игнорируя фон и декоративные детали.",
  "4. Если передано несколько изображений с тегами [img:N], структурируй ответ строго по этим тегам.",
].join("\n");



interface ImagePayload {
  mime: string;
  base64: string;
  hash: string;
  label: string;
}

const queuedScreenshots: ImagePayload[] = [];
let nextImageId = 1;

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function getClipboardImage(): { mime: string; base64: string } | null {
  const psScript = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "Add-Type -AssemblyName System.Drawing;",
    "if ([System.Windows.Forms.Clipboard]::ContainsImage()) {",
    "  $img = [System.Windows.Forms.Clipboard]::GetImage();",
    "  if ($null -ne $img -and $img.Width -gt 0 -and $img.Height -gt 0) {",
    "    $ms = New-Object System.IO.MemoryStream;",
    "    $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);",
    "    Write-Output ('png|' + [Convert]::ToBase64String($ms.ToArray()));",
    "    exit 0;",
    "  }",
    "}",
    "if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {",
    "  $files = [System.Windows.Forms.Clipboard]::GetFileDropList();",
    "  foreach ($f in $files) {",
    "    if ($f -match '\\.(png|jpe?g|webp|bmp)$' -and (Test-Path $f)) {",
    "      $ext = [System.IO.Path]::GetExtension($f).TrimStart('.').ToLower();",
    "      if ($ext -eq 'jpg') { $ext = 'jpeg' }",
    "      $bytes = [System.IO.File]::ReadAllBytes($f);",
    "      Write-Output ($ext + '|' + [Convert]::ToBase64String($bytes));",
    "      exit 0;",
    "    }",
    "  }",
    "}",
    "exit 1;",
  ].join(" ");

  try {
    const stdout = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Sta", "-NonInteractive", "-Command", psScript],
      { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }
    ).trim();

    if (!stdout || !stdout.includes("|")) return null;
    const sepIdx = stdout.indexOf("|");
    const mime = stdout.slice(0, sepIdx);
    const base64 = stdout.slice(sepIdx + 1);

    if (!base64 || base64.length < 64) return null;
    return { mime, base64 };
  } catch {
    return null;
  }
}

function addClipboardToQueue(ctx: ExtensionContext): void {
  const clip = getClipboardImage();

  // Жёсткая проверка: если в буфере текст, пустота или невалидные данные — номер не присваиваем
  if (!clip) {
    ctx.ui.notify(
      "В буфере обмена нет скриншота (возможно, там текст или пусто). Сделайте снимок (Win+Shift+S) и нажмите F12.",
      "warning"
    );
    return;
  }

  const hash = sha256(clip.base64);

  // Сопоставляем с уже добавленными в очередь скриншотами, чтобы не дублировать один и тот же снимок
  const duplicate = queuedScreenshots.find((item) => item.hash === hash);
  if (duplicate) {
    ctx.ui.notify(
      `Этот скриншот уже добавлен как [${duplicate.label}]. Сделайте новый снимок, чтобы присвоить следующий номер.`,
      "warning"
    );
    return;
  }

  const tag = `img:${nextImageId++}`;
  queuedScreenshots.push({
    mime: clip.mime,
    base64: clip.base64,
    hash,
    label: tag,
  });

  ctx.ui.pasteToEditor(`[${tag}]`);
  ctx.ui.setStatus("vision-queue", `📸 В очереди: ${queuedScreenshots.length} (последний: [${tag}])`);
}

function removeLastFromQueue(ctx: ExtensionContext): void {
  if (queuedScreenshots.length === 0) {
    ctx.ui.notify("Очередь скриншотов пуста", "info");
    return;
  }

  const removed = queuedScreenshots.pop()!;
  nextImageId = Math.max(1, nextImageId - 1);

  const currentText = ctx.ui.getEditorText();
  const tagPattern = new RegExp(`\\s*\\[${removed.label.replace(":", "\\:")}\\]`, "g");
  const updatedText = currentText.replace(tagPattern, "");
  if (updatedText !== currentText) {
    ctx.ui.setEditorText(updatedText);
  }

  if (queuedScreenshots.length === 0) {
    ctx.ui.setStatus("vision-queue", undefined);
    ctx.ui.notify(`Удалён [${removed.label}]. Очередь пуста`, "info");
  } else {
    const last = queuedScreenshots[queuedScreenshots.length - 1];
    ctx.ui.setStatus("vision-queue", `📸 В очереди: ${queuedScreenshots.length} (последний: [${last.label}])`);
    ctx.ui.notify(`Удалён [${removed.label}]. Осталось в очереди: ${queuedScreenshots.length}`, "info");
  }
}

function clearQueue(ctx: ExtensionContext): void {
  queuedScreenshots.length = 0;
  nextImageId = 1;
  ctx.ui.setStatus("vision-queue", undefined);
  ctx.ui.notify("Очередь скриншотов полностью очищена", "info");
}

export default function (pi: ExtensionAPI) {
  pi.registerShortcut("f12", {
    description: "Проверить буфер обмена, добавить скриншот и вставить [img:N]",
    handler: async (ctx) => {
      addClipboardToQueue(ctx);
    },
  });

  pi.registerShortcut("shift+f12", {
    description: "Удалить последний скриншот из очереди по убыванию",
    handler: async (ctx) => {
      removeLastFromQueue(ctx);
    },
  });

  pi.registerCommand("snap", {
    description: "Управление очередью скриншотов (/snap, /snap pop, /snap clear)",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (sub === "clear") {
        clearQueue(ctx);
        return;
      }
      if (sub === "pop" || sub === "undo") {
        removeLastFromQueue(ctx);
        return;
      }
      addClipboardToQueue(ctx);
    },
  });

  pi.registerTool({
    name: "analyze_image",
    label: "Analyze Images",
    description:
      "Анализирует скриншоты из очереди/буфера обмена или по списку путей. Если в тексте пользователя есть теги [img:1], [img:2] и т.д., обязательно сохрани их в параметре question, чтобы сопоставить каждый тег с нужным изображением.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "Подробный вопрос или задача для анализа изображений (с сохранением тегов [img:N], если они были в запросе пользователя)",
      }),
      image_paths: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Необязательный список путей к файлам. Если не указан — берутся скриншоты из очереди [img:N] или текущий скриншот из буфера обмена.",
        })
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const images: ImagePayload[] = [];

      if (params.image_paths && params.image_paths.length > 0) {
        for (const rawPath of params.image_paths) {
          const cleanPath = rawPath.replace(/^["']|["']$/g, "").trim();
          if (!cleanPath) continue;
          const fullPath = path.resolve(ctx.cwd, cleanPath);
          if (!fs.existsSync(fullPath)) {
            return {
              content: [{ type: "text", text: `Ошибка: файл не найден по пути ${fullPath}` }],
              isError: true,
            };
          }
          const ext = path.extname(fullPath).toLowerCase().replace(".", "") || "png";
          const mime = ext === "jpg" ? "jpeg" : ext;
          const base64 = fs.readFileSync(fullPath).toString("base64");
          images.push({
            mime,
            base64,
            hash: sha256(base64),
            label: path.basename(fullPath),
          });
        }
      } else {
        images.push(...queuedScreenshots);

        if (images.length === 0) {
          const clip = getClipboardImage();
          if (clip) {
            images.push({
              mime: clip.mime,
              base64: clip.base64,
              hash: sha256(clip.base64),
              label: "img:1",
            });
          }
        }
      }

      if (images.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "Ошибка: в очереди и буфере обмена Windows нет ни одного скриншота. Сделайте скриншот (Win+Shift+S) и повторите запрос.",
            },
          ],
          isError: true,
        };
      }

      const contentParts: Array<
        { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
      > = [{ type: "text", text: params.question }];

      images.forEach((img) => {
        contentParts.push({
          type: "text",
          text: `\n[${img.label}]`,
        });
        contentParts.push({
          type: "image_url",
          image_url: { url: `data:image/${img.mime};base64,${img.base64}` },
        });
      });

      const response = await fetch(LLAMA_SERVER_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${LLAMA_API_KEY}`,
        },
        signal,
        body: JSON.stringify({
          model: VISION_MODEL,
          temperature: 0.1,
          max_tokens: 700,
		  chat_template_kwargs: { enable_thinking: false },
          messages: [{ role: "system", content: VISION_SYSTEM_PROMPT },{ role: "user", content: contentParts }],
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        return {
          content: [{ type: "text", text: `Ошибка vision-сервера (${response.status}): ${errText}` }],
          isError: true,
        };
      }

      const data = await response.json();
      const answer = data.choices?.[0]?.message?.content ?? "Пустой ответ от vision-модели";

      if (!params.image_paths || params.image_paths.length === 0) {
        queuedScreenshots.length = 0;
        nextImageId = 1;
        ctx.ui.setStatus("vision-queue", undefined);
      }

      return {
        content: [{ type: "text", text: answer }],
        details: {
          model: VISION_MODEL,
          count: images.length,
          sources: images.map((i) => i.label),
        },
      };
    },
  });
}
