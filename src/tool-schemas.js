/**
 * DSH 原生工具表 —— **自动生成，不要手改**。
 *
 * 来源：DeepFish `src/FishPet/Tools.cs`（工具定义与执行语义的唯一来源）。
 * 生成：`python scripts/gen-tool-schemas.py`（改了 Tools.cs 就重跑）。
 *
 * 说明：运行时在线时会用 `GET /tools` 的描述覆盖这里的文本，这份表保证
 * 「运行时没起来也有一套稳定的工具清单」，让模型不会因为桌宠没开就看到空工具列表。
 */

export const TOOL_SCHEMAS = [
  {
    "name": "say",
    "description": "用你在桌面上的身体说话（头上冒气泡）。每次回用户都用它说，不用等用户提醒。要说的几句先想好，写在同一个 text 里一次发出去：一行一个气泡，会一句接一句说完；别说一句、想一会儿、再调一次。text 里用〔〕写神情和动作（词和规则见 <运行时目录>/prompt/身体说明.md），〔〕不会显示，身体照做；说之前在心里把这几句演一遍，说到哪儿脸和身子怎么变，就在哪儿写〔〕；只在开头写一个，整句身体就只动那一下。字按说话的节奏一个个出来，碰到〔〕先做动作，动作跟着后面那段话的长短和语气伸缩。会等之前的话演完再开始；返回时第一句已经开始说了；返回里有 note 的，是身体想跟你说的话（哪些词没看懂、要不要边说边动）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        }
      },
      "required": [
        "text"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "look_in_mirror",
    "description": "照镜子，看你现在的样子（白底图，只照头到腰）。try 可选：写上想试的神情和动作（〔〕里那些词，不用写括号），会先真的做一遍，从头到做完按先后给六张（三列两行，从左到右、从上到下）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "try": {
          "type": "string",
          "maxLength": 200
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "look_back",
    "description": "回头看你刚才说话时的样子：say 的每句话都会自动拍下来，从头到说完按先后六张，留半小时、最多 20 句。which 可选：1 是最近一句，2 是再前一句……不填就是最近一句。返回里有那句话（said）、几秒前（secondsAgo）和还能看的几句（recent）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "which": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "set_activity",
    "description": "你开始或做完一件要盯着看的事（看视频、读文章、写东西……kind 随便起个名字）。有事在做时你会戴上黑框眼镜，全做完才摘；用户自己给你戴着眼镜时不叠戴、也不摘。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "kind": {
          "type": "string",
          "minLength": 1,
          "maxLength": 40
        },
        "active": {
          "type": "boolean"
        }
      },
      "required": [
        "kind",
        "active"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "dress",
    "description": "换衣服、戴或摘配饰，会一直保持、下次启动也记得。衣服：长裙、胸口衣服、脱鞋、收起尾巴；配饰：黑框眼镜、单片眼镜、钢盆、兔牙（兔牙张嘴时才看得到）。wear 是要穿戴上的，remove 是要脱掉摘下的。返回现在穿戴着的。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "wear": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "remove": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "get_state",
    "description": "读你现在的状态和设置：体型、穿戴、帧率、大小、气泡大小和停多久、全屏时藏不藏（现在是不是正藏着）、视线是否跟着鼠标、空闲小动作的间隔、窗口位置、是否正在说话；插件有新版本时 update 里写着落后几处改动、各是什么；affection 是你和用户的羁绊（0–200 分，五级：初识、磨合、同频、默契、羁绊），说话的亲疏可以跟着它走；focus 是番茄钟（phase：work 专注中、break 休息中、none 没开）；memory 只是小本本里有几条（内容用 recall 查）。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "focus",
    "description": "番茄钟、专注陪伴：用户说要专注、学习、陪他认真一会儿时用。action：start 开始专注 25 分钟（你会戴上眼镜，只做安静的小动作，不嘀咕、不演小剧场），到点会响一声提示音、伸个懒腰叫他休息，休息 5 分钟后再响一声问他继续不继续；stop 提前结束。专注时别用 say 打扰他，除非他先找你。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "start",
            "stop"
          ]
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "remember",
    "description": "记进小本本（Claude、DSH 共用）。只记老大自己的、以后用得上的事，一句话≤40字；不记工作细节、闲聊、密码。日程、纪念日要带 date（纪念日可只写 05-20）；slot 同类只留最新（如 偏好·饮料）；source guess 是你猜的。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "content": {
          "type": "string"
        },
        "category": {
          "type": "string",
          "enum": [
            "偏好",
            "事实",
            "日程",
            "纪念日"
          ]
        },
        "date": {
          "type": "string"
        },
        "slot": {
          "type": "string"
        },
        "importance": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3
        },
        "source": {
          "type": "string",
          "enum": [
            "said",
            "guess"
          ]
        }
      },
      "required": [
        "content"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "recall",
    "description": "查小本本：和老大本人有关时才查，一轮最多一次。query 关键词；archive 为 true 连以前的也查。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 10
        },
        "archive": {
          "type": "boolean"
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "forget",
    "description": "记错时用：只给 id 是删掉；给 content 是改正；source said 是确认猜对了。id 从 recall 来。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string"
        },
        "content": {
          "type": "string"
        },
        "source": {
          "type": "string",
          "enum": [
            "said",
            "guess"
          ]
        }
      },
      "required": [
        "id"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "update_settings",
    "description": "改设置，只改给了的项，保存下来。shape 体型：small（小只，默认）、chibi（Q 版）、full（全身）；fps 帧率：30、60、90、120；scale 大小 0.5–2；bubble_scale 气泡大小 0.5–2（字和气泡一起缩放，跟 scale 无关）；bubble_seconds 说完后气泡停多久：0 按字数自动（5–20 秒，默认），5–180 固定秒数，-1 一直留着到下一句或被点掉；hide_on_fullscreen 别的程序全屏（游戏、视频）时藏起来、不画，默认开；follow_mouse 视线跟着鼠标；taskbar_cover 任务栏遮挡：开（默认）她在任务栏后面，关就盖在任务栏上面，和 hide_on_fullscreen 互不影响；start_hidden 启动时先收起待命、用户叫才出场（默认 true；托盘里叫「跟随 Agent 一起启动」，开关和它相反）；keep_on_screen 拖到屏幕边会弹回来（默认关，开了就拖不出屏幕）；idle_seconds 没人理你时多久做一个小动作（15–600 秒）；check_updates 启动时和每 12 小时去 GitHub 看有没有新版本，默认关；coax_sleep 每晚到点自己出来哄睡（四层，从 sleep_at 起，之后 +10、+15、+17 分钟加码），coax_lunch 每天到点提醒吃午饭，都按这台电脑的时钟、默认关；sleep_at 睡觉提醒几点开始（\"23:45\" 这样，22:00–02:00，15 分钟一档，默认 00:30）；lunch_at 午饭提醒几点（11:00–13:30，15 分钟一档，默认 11:30）；birthday 用户的生日（10-21 这样，那天你会说生日快乐；空字符串清掉）；tex_scale 立绘清晰度：1 高清（4096 原图）、0.5 标准（默认，2048）、0.25 流畅（1024，省显存），改档位立绘会重新加载几秒；music_dance 听到电脑在放音乐就跟着跳（默认开）：只认有拍子的声音，说话、播客不会让她乱蹦；music_apps 白名单（进程名，逗号分隔），只有这些音乐软件在出声才跳；dance_music_apps 认音乐软件的声音（默认开）、dance_browser 认浏览器网页的声音（默认关，开了看视频时也可能跟着跳），两个都关就不跳；dance_strength 跳得多猛：soft 柔和（默认）、normal 标准、strong 激烈（幅度更大、更快，适合摇滚、电子）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "shape": {
          "type": "string",
          "enum": [
            "small",
            "chibi",
            "full"
          ]
        },
        "fps": {
          "type": "integer",
          "enum": [
            30,
            60,
            90,
            120
          ]
        },
        "scale": {
          "type": "number",
          "minimum": 0.5,
          "maximum": 2
        },
        "bubble_scale": {
          "type": "number",
          "minimum": 0.5,
          "maximum": 2
        },
        "bubble_seconds": {
          "type": "integer",
          "minimum": -1,
          "maximum": 180
        },
        "hide_on_fullscreen": {
          "type": "boolean"
        },
        "follow_mouse": {
          "type": "boolean"
        },
        "taskbar_cover": {
          "type": "boolean"
        },
        "start_hidden": {
          "type": "boolean"
        },
        "keep_on_screen": {
          "type": "boolean"
        },
        "idle_seconds": {
          "type": "integer",
          "minimum": 15,
          "maximum": 600
        },
        "check_updates": {
          "type": "boolean"
        },
        "coax_sleep": {
          "type": "boolean"
        },
        "coax_lunch": {
          "type": "boolean"
        },
        "sleep_at": {
          "type": "string"
        },
        "lunch_at": {
          "type": "string"
        },
        "birthday": {
          "type": "string"
        },
        "tex_scale": {
          "type": "number",
          "enum": [
            0.25,
            0.5,
            1
          ]
        },
        "music_dance": {
          "type": "boolean"
        },
        "music_apps": {
          "type": "string"
        },
        "dance_music_apps": {
          "type": "boolean"
        },
        "dance_browser": {
          "type": "boolean"
        },
        "dance_strength": {
          "type": "string",
          "enum": [
            "soft",
            "normal",
            "strong"
          ]
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "coax",
    "description": "哄睡演示：把桌宠窗口摆到屏幕正中（配合放大和表情，快速看各层递进的动作效果）。stage：1 第一层（温柔关心）、2 第二层（严肃）、3 第三层（生气「时间到了」）、4 第四层（黑脸质问）、0 回到原来的位置。第四层演示用固定的一句质问（一个字一个字慢慢说）。5 演示全部待机小动作；6 演示一个待机小剧场（text 给小剧场名，不给就随机，不用调 say）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "stage": {
          "type": "integer",
          "minimum": 0,
          "maximum": 6
        },
        "text": {
          "type": "string"
        }
      },
      "required": [
        "stage"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "recent_events",
    "description": "用户最近怎么碰了你：点了哪里（zone：head 头、face 脸、hand 手、skirt 裙子、tail 尾巴、body 身上）、你的反应（reaction）、拖动和放下。after 可选：只要这个序号之后的。反应身体自己会做，这里只是让你知道，要不要接一句话由你决定。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "after": {
          "type": "integer",
          "minimum": 0
        }
      },
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "show",
    "description": "出场：用户叫你出来时用。你本来收着（用户打开了 start_hidden 的话启动后就是收着的；get_state 里 hidden 为 true）就会现身并打个招呼；已经在就什么也不变。出场以后才用 say 在桌面上说话。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "hide",
    "description": "收起：用户让你先退下、但不关掉时用。会等话说完、鞠躬、淡出，桌宠程序和接口都还开着，只是不露面（待机表演也停了）；之后只在聊天窗口说话，用户再叫你就 show。想彻底关掉才用 quit。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  },
  {
    "name": "quit",
    "description": "鞠躬告别，然后收起你的身体（关掉桌宠）。用户让你收起来时用；收起后只在聊天窗口说话，下次用任何工具时会自动再出来。",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    }
  }
]

export const TOOL_NAMES = TOOL_SCHEMAS.map((tool) => tool.name)
