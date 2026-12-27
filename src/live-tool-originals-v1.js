// Frozen live model-visible tool descriptions/schemas captured 2026-12-26 21:04 (from owner session request header).
export const LIVE_TOOL_ORIGINALS_V1 = {
  "cua_run_code": {
    "description": "Run a TypeScript program to observe and operate desktop applications. The global cua object is ready to use; retain application and window objects across calls. Call other session tools directly outside cua_run_code. Use inspect(...values) to display selected text and images. The program contains TypeScript REPL statements; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory. Top-level declarations and await are supported; top-level return is not supported. Use inspect(...values) to display output. Do not use console. Use the raw form of a template literal only for short text whose backslashes must stay exactly as written, such as a regular expression; write other text, in particular file contents and commands, as ordinary strings. Write file contents as an array of quoted strings, one line each, joined with newlines; never as one template literal. The program runs in strict mode: assigning an undeclared name throws, so use globalThis for intentional globals; eval and new Function are unavailable. Variables, functions, and imported modules remain in memory for this Agent across calls. Each call runs one program in its own top-level scope. Its top-level let, const, var, class, and function declarations, and the names it received from earlier programs, are copied into the top-level scope of later programs: later programs receive copies of these variables, not references to them, so an object they hold is still shared. In one program, either use a copied name or declare it again; do not declare a name and also use its copied value. Assigning to a copied name, even one declared with const, changes only this program's copy, which later programs receive. Do not declare var inside blocks; a block-level var changes which value later programs copy. Functions and still-running code from earlier programs keep the values they captured, and assignments they make later are not copied; keep shared mutable state in objects. If a program fails before a declaration of an existing name finishes, later programs keep that name's earlier value. Use await import(...) for modules; require and module are unavailable. Relative import specifiers resolve from the working directory of this environment's first program, while process.cwd() and relative file paths follow each program's working directory. Direct filesystem access follows the environment's launch-time sandbox policy; process.env starts empty. Timeout and cancellation results say whether retained variables were preserved or cleared. Restart, sandbox changes, or process failure clears them. Recreate missing variables and resources; conversation history does not restore state. Earlier mutations and tool effects are not rolled back. Approved sandbox escalations use a fresh environment and discard its variables afterward. Await tools and cleanup before the program ends; unfinished tools reject. After completion, timeout, or cancellation, new tool calls are rejected and captured output is discarded; background work may still change state. Await child-process completion before the program ends; raw output belongs to the active evaluation. Each program starts in the Session's current directory. Running programs keep their initial directory. A sandbox escalation approves this complete program for one execution only. Nested tools retain their own policies and approvals. Request wider access only after evidence of a denial. Earlier effects may already have completed: inspect them before explicitly retrying. Programs are never replayed automatically.",
    "parameters": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string",
          "description": "The TypeScript program to execute, following this tool's execution instructions."
        },
        "description": {
          "type": "string",
          "description": "Clear, concise description of what this program does in active voice, 5-10 words (shown in the UI). Examples: \"Count TODO markers across packages\"; \"Read failing test and its fixture\"; \"Rename config key in every cordis.yml\"."
        },
        "timeoutMs": {
          "type": "number",
          "description": "Positive elapsed-time budget in milliseconds, including nested tool and approval waits. Default 120000; capped at 600000. Zero does not disable the deadline."
        },
        "sandbox_permissions": {
          "type": "string",
          "description": "Wider sandbox mode for this complete program execution; requires justification and approval.",
          "enum": [
            "workspace-write",
            "danger-full-access"
          ]
        },
        "justification": {
          "type": "string",
          "description": "Reason this complete program needs wider access, shown to the user for approval. Use the language of the user’s current request."
        }
      },
      "required": [
        "code",
        "description"
      ]
    }
  },
  "pwsh": {
    "description": "Execute a PowerShell command (`pwsh -Command`) and return its stdout/stderr. Each call runs in a fresh pwsh process; pass `workdir` instead of using `cd`. Paths use native Windows form (`C:\\...`); read environment variables with `$env:NAME`. Managed `$env:DSH_*` variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. On Windows a force-killed command settles as `[exit code: 1]` without a signal marker — treat it as an interruption, not a command failure. Provide `description` before `command` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. Do not assign to automatic variables such as `$HOME`; variable names are case-insensitive, so `$home` is the same read-only variable. Commands may run under a file sandbox; a blocked file operation is reported as `[sandbox: file access denied under <mode> mode]`, a policy denial: do not retry another way. Under the Windows sandbox, read-only pwsh runs in PowerShell ConstrainedLanguage mode, while workspace-write stays in FullLanguage unless host policy says otherwise. In read-only, prefer cmdlets and core types (`[string]`, `[datetime]`, `[regex]`, `[guid]`); .NET static calls (`[System.IO.*]::`, `[math]::`), `Add-Type`, COM objects, and reflection fail with \"only core types\" errors. `-f` formatting, property access, and core cmdlets work. In both confined modes, programs cannot open named pipes, so a command that captures another program's output through piped stdio (Node.js `child_process.spawn`/`exec` with the default `stdio: 'pipe'`) fails with EPERM, while `stdio: 'inherit'` and `stdio: 'ignore'` spawns work and PowerShell's own pipelines are unaffected. That EPERM is the documented boundary: do not retry the command another way — escalate the exact command once or restructure it to avoid capturing output.",
    "parameters": {
      "type": "object",
      "properties": {
        "description": {
          "type": "string",
          "description": "Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI). Examples: \"ls\" → \"List files in current directory\"; \"git status\" → \"Show working tree status\"; \"Get-Process\" → \"List running processes\"."
        },
        "command": {
          "type": "string",
          "description": "The PowerShell command to execute."
        },
        "timeoutMs": {
          "type": "number",
          "description": "Timeout in milliseconds. The executor applies its configured default and cap; on expiry the command moves to the background as a job instead of being killed."
        },
        "workdir": {
          "type": "string",
          "description": "Working directory for this command. Defaults to the session workspace; a relative path is resolved against it."
        },
        "run_in_background": {
          "type": "boolean",
          "description": "Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies."
        },
        "sandbox_permissions": {
          "type": "string",
          "description": "The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval.",
          "enum": [
            "workspace-write",
            "danger-full-access"
          ]
        },
        "justification": {
          "type": "string",
          "description": "Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user’s current request."
        }
      },
      "required": [
        "description",
        "command"
      ]
    }
  },
  "plugin_manager": {
    "description": "List plugins or bundles in the current profile, enable or disable them, install a bundle, or remove an installed bundle. Every action requires danger-full-access permission or approval for this call. Approval does not change the session permission mode. Changes affect every session in this profile. List first to obtain exact identifiers. Package installation can execute allowed build scripts. The application field of a change result is authoritative: applied means the change is in effect and needs no restart; any other value carries nextStep, which says what to do or tell the user. Unmet DSH version requirements (engines.dsh, else DSH peer dependencies) block installation and activation. Version exemptions risk crashes and data loss: warn the user and obtain explicit permission for the exact plugin and runtime versions before granting one.",
    "parameters": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "description": "Management operation.",
          "enum": [
            "list_plugins",
            "list_bundles",
            "set_plugin",
            "set_bundle",
            "install_bundle",
            "remove_bundle",
            "list_version_exemptions",
            "set_version_exemption"
          ]
        },
        "target": {
          "type": "string",
          "description": "Plugin entry id, bundle package name, or installation spec, according to action. For an Official catalog entry, pass list_bundles installTarget.spec to install_bundle."
        },
        "enabled": {
          "type": "boolean",
          "description": "Required for set operations; defaults to true for installation. For set_version_exemption, true grants and false revokes."
        },
        "runtimeVersion": {
          "type": "string",
          "description": "For set_version_exemption: exact DSH version from list_version_exemptions. Target must be the manifest package-name@version, not an alias or version range."
        },
        "acceptRisk": {
          "type": "boolean",
          "description": "For granting an exemption: true only after warning the user about possible crashes and data loss and receiving explicit permission for this exact plugin/runtime pair. General installation permission is not enough."
        },
        "approvedBuilds": {
          "type": "array",
          "description": "For install_bundle: pass names from pendingBuilds only after the user explicitly approves running their install scripts in the conversation. This grants persistent permission for this profile.",
          "items": {
            "type": "string"
          }
        },
        "registry": {
          "type": "string",
          "description": "For install_bundle: the npm registry URL asked first, when the user names one; otherwise the configured registry is asked, and its configured fallbacks while a registry is unreachable."
        },
        "offset": {
          "type": "number",
          "description": "Zero-based list offset; defaults to 0."
        },
        "limit": {
          "type": "number",
          "description": "List page size, from 1 to 100; defaults to 25."
        }
      },
      "required": [
        "action"
      ]
    }
  },
  "schedule_create": {
    "description": "Create a scheduled task. At each occurrence of rrule, prompt is delivered to the target session as a scheduled message from the user. The result includes the task id and the next occurrence as scheduledAt in UTC and scheduledAtLocal in the zone of rrule. After downtime, only the latest missed occurrence is delivered. Delivery can repeat after a crash.",
    "parameters": {
      "type": "object",
      "properties": {
        "title": {
          "type": "string",
          "description": "Task name of at most 120 characters in the user's language: action plus object. Omit timing, status, ids, and bracketed suffixes."
        },
        "prompt": {
          "type": "string",
          "description": "Instruction delivered at each occurrence."
        },
        "rrule": {
          "type": "string",
          "description": "Supported RFC 5545 subset: one DTSTART line, a newline, and one RRULE line. DTSTART ends in Z for UTC or carries TZID with an IANA time zone; a fixed offset such as UTC+5 is Etc/GMT-5, with the sign reversed. DTSTART must name an existing local time. A TZID rule keeps local clock time across daylight-saving changes; generated nonexistent local times are skipped, and repeated ones occur once, at the earlier instant. DTSTART may be in the past; delivery starts with the first occurrence after creation. A one-time delivery is RRULE:FREQ=DAILY;COUNT=1. No SECONDLY; BYSECOND takes one value. COUNT is at most 1000; use UNTIL for longer rules. MINUTELY and HOURLY accept no BY parts, so select clock times with DAILY or WEEKLY plus BYHOUR and BYMINUTE. BYMONTHDAY and ordinal BYDAY require MONTHLY or YEARLY; BYYEARDAY and BYWEEKNO require YEARLY. Ordinal BYDAY cannot combine with BYWEEKNO. Each FREQ period allows at most 10080 candidates before BYSETPOS, which accepts at most 31 values. UNTIL is a UTC instant ending in Z. Example: \"DTSTART;TZID=Asia/Singapore:20260901T080000\\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1\""
        },
        "target": {
          "type": "string",
          "description": "this_session delivers to this session; new_once delivers to the same new session every time, opened at the first delivery; new opens a different new session for every delivery. New sessions use this session's working directory and preset. With this_session or new_once, a delivery waits until the previous one finishes, and only the latest occurrence that passed meanwhile is delivered. Use this_session for reminders and for follow-ups to this conversation; use new_once or new for independent work, such as a recurring report, and whenever the user asks for a new conversation.",
          "enum": [
            "this_session",
            "new_once",
            "new"
          ]
        }
      },
      "required": [
        "title",
        "prompt",
        "rrule",
        "target"
      ]
    }
  },
  "schedule_edit": {
    "description": "Update, pause, resume, or delete one scheduled task by id. Deleting does not retract queued messages.",
    "parameters": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "description": "Task id."
        },
        "action": {
          "type": "string",
          "description": "update applies the provided fields, at least one; delete removes the task.",
          "enum": [
            "update",
            "delete"
          ]
        },
        "title": {
          "type": "string",
          "description": "Task name of at most 120 characters in the user's language: action plus object. Omit timing, status, ids, and bracketed suffixes."
        },
        "prompt": {
          "type": "string",
          "description": "New instruction delivered at each occurrence."
        },
        "rrule": {
          "type": "string",
          "description": "New recurrence in the schedule_create rrule format."
        },
        "target": {
          "type": "string",
          "description": "Omit to retain the destination and its creation settings. Providing target replaces them; new_once reserves a different Session. New targets capture this Session's working directory and preset. Choices are the same as schedule_create.",
          "enum": [
            "this_session",
            "new_once",
            "new"
          ]
        },
        "active": {
          "type": "boolean",
          "description": "false pauses the task; true resumes only if its timing has a future occurrence. Otherwise provide a new rrule."
        },
        "expectedUpdatedAt": {
          "type": "string",
          "description": "updatedAt from the latest result that returned this task; if the task changed after that result, the result is schedule_conflict and nothing changes."
        }
      },
      "required": [
        "id",
        "action"
      ]
    }
  },
  "qq_chat": {
    "description": "QQ 发送与聊天入口。日常直接 action=\"send\"：chat 用信封里的 private:<QQ号> 或 group:<群号>，text 或 sticker；引用 reply_to=message_id，群 @ 用 at=[\"QQ号\"]。 发送风格硬闸默认关闭：普通文字没有单条字数上限，也不限制同聊天连续条数，直接发送即可；allow_long 仅为兼容保留、可省略。只有以后显式启用 styleGateEnabled 时，才按当前 styleMaxChars/styleMaxConsecutiveText 生效。含文字的 send 在真正受理前会自动用本步思考做记忆/群梗被动召回；命中时本次 qq_chat send 工具调用会被暂缓（不产生工具结果或回执，也不发送），命中作为单独的 <qq-send-memory-recall> 消息插到下一步之前，读后再重新调用 send。没拿到 confirmed/partial 不要声称已送达。成功发送（confirmed/partial）回执带 signed stickerCombo：同聊天连续同一张纯表情按 1、2、3…递增；换图或配字表情从 1 重计；没发表情的纯文字/文件/戳/撤回是 miss，正 combo 第一次断连为 0，之后连续未发表情依次 -1、-2、-3…（无记录首次记 0）；之后任何表情回到正 1。只统计不拦截，失败/不确定/缓存回放不推进。 其它动作：chats、history、search、send_file、send_poke、accept_group_invite。search 还支持 mode=semantic（自然语言 query）做全归档本地语义召回，默认 keyword 行为不变。 完整说明用 qq_toolkit path=\"tools/qq_chat\"。",
    "parameters": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "chats",
            "send",
            "send_file",
            "send_poke",
            "accept_group_invite",
            "history",
            "search"
          ],
          "description": "chats | send | send_file | send_poke | accept_group_invite | history | search"
        },
        "chat": {
          "type": "string",
          "description": "Target chat key such as group:123456 or private:10001. Required for send/send_file/history and for non-owner search; optional owner search filter."
        },
        "text": {
          "type": "string",
          "description": "Message text for send. Plain text; Markdown is not rendered by QQ. Optional when sticker is provided."
        },
        "allow_long": {
          "type": "boolean",
          "description": "Legacy compatibility only; may be omitted. The style hard gate is off by default, so this has no effect. If styleGateEnabled is explicitly enabled, true waives only the styleMaxChars length cap, never the styleMaxConsecutiveText consecutive-text cap."
        },
        "sticker": {
          "type": "string",
          "description": "Optional cached sticker name or file name from qq_sticker list. Sent as an image segment with sub_type=1."
        },
        "file": {
          "type": "string",
          "description": "For send_file only: local path of a regular file to upload. Relative paths resolve against the supervisor session's current working directory."
        },
        "name": {
          "type": "string",
          "description": "For send_file only: optional display filename; defaults to the file basename. It must be a name, not a path."
        },
        "user_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ],
          "description": "For send_poke only: target QQ user id. Required for a group poke; optional for a private poke (must be the chat peer if given)."
        },
        "flag": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ],
          "description": "For accept_group_invite: the pending-invite flag, which for a qun.invite card is the msgseq query parameter in its jumpUrl."
        },
        "group_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ],
          "description": "For accept_group_invite: optional expected group number (the groupcode from the card URL). Used to verify the joined group and skip an already-accepted invite."
        },
        "reply_to": {
          "type": "string",
          "description": "Optional message_id in the same chat to quote."
        },
        "at": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Optional QQ user ids to mention as real @ in a group send."
        },
        "limit": {
          "type": "integer",
          "description": "Maximum chats (chats, default 100) or messages (history/search, default 20, max 100)."
        },
        "offset": {
          "type": "integer",
          "description": "For search: number of matching messages to skip for pagination (default 0)."
        },
        "sender": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ],
          "description": "For search: exact sender QQ id filter."
        },
        "query": {
          "type": "string",
          "description": "For search: keyword mode uses a case-insensitive literal substring (whitespace means no keyword filter); semantic mode requires a natural-language question/phrase."
        },
        "mode": {
          "type": "string",
          "enum": [
            "keyword",
            "semantic"
          ],
          "description": "For search: keyword (default exact substring/pagination) or semantic (local BGE recall over the full archive)."
        },
        "min_similarity": {
          "type": "number",
          "description": "For search mode=semantic: optional cosine floor 0-1 (default 0.45)."
        },
        "after": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ],
          "description": "For search: inclusive lower time bound as epoch milliseconds or ISO/date-time string; bare YYYY-MM-DD is local midnight."
        },
        "before": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ],
          "description": "For search: exclusive upper time bound as epoch milliseconds or ISO/date-time string; bare YYYY-MM-DD is local midnight."
        },
        "source": {
          "type": "string",
          "enum": [
            "ledger",
            "remote"
          ],
          "description": "For history: ledger (default, bounded plugin-local recent records) or remote (OneBot server history)."
        },
        "message_seq": {
          "type": "string",
          "description": "For history source=remote: start at this message_seq (shown on returned remote messages) to page older messages."
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  },
  "dsh_sessions": {
    "description": "DSH 会话管理入口：list / presets / state / read / send / wait / create / cancel / rename / fork / select_model / compact / queue_edit 等。完整说明用 qq_toolkit path=\"tools/dsh_sessions\"。",
    "parameters": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "list",
            "presets",
            "state",
            "read",
            "send",
            "wait",
            "create",
            "cancel",
            "rename",
            "fork",
            "select_model",
            "compact",
            "queue_edit",
            "archive",
            "unarchive",
            "set_permission"
          ],
          "description": "Management action."
        },
        "session_id": {
          "type": "string",
          "description": "Target session id (except list/presets/create; compact only accepts your own supervisor session and may omit it)."
        },
        "limit": {
          "type": "integer",
          "description": "Row or message limit."
        },
        "running_only": {
          "type": "boolean",
          "description": "list: only running sessions."
        },
        "include_subagents": {
          "type": "boolean",
          "description": "list: include subagent-origin rows (default true)."
        },
        "before_seq": {
          "type": "integer",
          "description": "read: exclusive upper bound for an older page."
        },
        "mode": {
          "type": "string",
          "enum": [
            "queue",
            "steer"
          ],
          "description": "send: delivery mode (default queue)."
        },
        "message": {
          "type": "string",
          "description": "send: instruction text."
        },
        "timeout_ms": {
          "type": "integer",
          "description": "wait: timeout in ms (1000-60000, default 30000)."
        },
        "after_seq": {
          "type": "integer",
          "description": "wait: only assistant messages after this sequence."
        },
        "max_messages": {
          "type": "integer",
          "description": "wait: assistant message cap (1-100)."
        },
        "cwd": {
          "type": "string",
          "description": "create: absolute working directory."
        },
        "agent_preset": {
          "type": "string",
          "description": "create: agent preset id."
        },
        "title": {
          "type": "string",
          "description": "create/rename: session title."
        },
        "at_seq": {
          "type": "integer",
          "description": "fork: inclusive cut sequence."
        },
        "allow_migration": {
          "type": "boolean",
          "description": "fork: allow migration preflight."
        },
        "origin": {
          "type": "string",
          "enum": [
            "side"
          ],
          "description": "fork: optional side origin."
        },
        "provider": {
          "type": "string",
          "description": "select_model: provider id."
        },
        "model": {
          "type": "string",
          "description": "select_model: model id."
        },
        "reasoning_effort": {
          "type": "string",
          "description": "select_model: optional reasoning effort id."
        },
        "item_id": {
          "type": "string",
          "description": "queue_edit: queued item id."
        },
        "queue_action": {
          "type": "string",
          "enum": [
            "edit",
            "remove",
            "steer"
          ],
          "description": "queue_edit: action."
        },
        "queue_text": {
          "type": "string",
          "description": "queue_edit: replacement text for edit."
        },
        "preset": {
          "type": "string",
          "description": "set_permission: permission preset name."
        },
        "stop_activity": {
          "type": "boolean",
          "description": "archive: stop the session activity while archiving."
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  }
}
