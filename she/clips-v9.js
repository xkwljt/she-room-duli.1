// 由 make-offline.mjs 生成，请勿手改。源：model-v9.json
window.SHE_V9 = {
  "clips": {
    "idle": {
      "src": "../../发呆循环/发呆循环-1.mp4",
      "label": "躺着发呆",
      "role": "loop",
      "dur": 4.821,
      "fps": 60
    },
    "grab": {
      "src": "assets/grab.mp4",
      "label": "拿手机",
      "role": "in",
      "dur": 6.166667,
      "fps": 60
    },
    "phone": {
      "src": "../../看手机动作循环/看手机动作循环-1-hold.mp4",
      "label": "看手机",
      "role": "loop",
      "dur": 5.066667,
      "fps": 60
    },
    "grab_rev": {
      "src": "assets/grab_rev.mp4",
      "label": "放下手机回到发呆",
      "role": "out",
      "dur": 6.166667,
      "fps": 60
    },
    "sleep_in": {
      "src": "../../睡觉/段1_入睡过渡.mp4",
      "label": "入睡过渡",
      "role": "in",
      "dur": 10.125,
      "fps": 24
    },
    "sleep": {
      "src": "../../睡觉/段2_睡觉_无缝循环.mp4",
      "label": "睡着了",
      "role": "loop",
      "dur": 10.125,
      "fps": 24
    },
    "sleep_out": {
      "src": "../../睡觉/段3_睡醒_回到起始帧.mp4",
      "label": "睡醒 · 回到起始帧",
      "role": "out",
      "dur": 10.125,
      "fps": 24
    },
    "desk_happy_in": {
      "src": "../../看电脑/下床B_开心版.mp4",
      "label": "开心地下床（看电脑·高精力）",
      "role": "in",
      "dur": 10.125,
      "fps": 24
    },
    "desk_reluctant_in": {
      "src": "../../看电脑/下床A_犹豫版.mp4",
      "label": "犹豫地下床（看电脑·低精力）",
      "role": "in",
      "dur": 10.125,
      "fps": 24
    },
    "desk_mid": {
      "src": "../../看电脑/中段_走到电脑前_开机_看屏幕.mp4",
      "label": "走到电脑前 · 开机 · 看屏幕",
      "role": "in",
      "dur": 10.125,
      "fps": 24
    },
    "desk": {
      "src": "../../看电脑/看电脑循环-loop.mp4",
      "label": "电脑前面",
      "role": "loop",
      "dur": 8.383333,
      "fps": 60
    },
    "desk_out": {
      "src": "../../看电脑/尾段_复原回床.mp4",
      "label": "离开电脑 · 复原回床",
      "role": "out",
      "dur": 10.125,
      "fps": 24
    },
    "read_in": {
      "src": "../../看书/下床拿书.mp4",
      "label": "下床去书架拿书",
      "role": "in",
      "dur": 10.154,
      "fps": 60
    },
    "read": {
      "src": "../../看书/段1_打开书_无缝循环_可播放版.mp4",
      "label": "打开书慢慢看",
      "role": "loop",
      "dur": 10.125,
      "fps": 24
    },
    "read_out": {
      "src": "../../看书/段2_合书放回_回到床上_可播放版.mp4",
      "label": "合上书放回 · 回床上",
      "role": "out",
      "dur": 10.125,
      "fps": 24
    },
    "draw_in": {
      "src": "../../画画/段1_起身坐椅开始画画.mp4",
      "label": "起身坐到画板前",
      "role": "in",
      "dur": 10.125,
      "fps": 24
    },
    "draw": {
      "src": "../../画画/段2_画画_无缝循环.mp4",
      "label": "在画画",
      "role": "loop",
      "dur": 10.125,
      "fps": 24
    },
    "draw_out": {
      "src": "../../画画/段3_复原回床.mp4",
      "label": "放下画板 · 回床上",
      "role": "out",
      "dur": 10.125,
      "fps": 24
    },
    "window_in": {
      "src": "../../看窗/去看窗.mp4",
      "label": "走到窗边",
      "role": "in",
      "dur": 2.794,
      "fps": 60
    },
    "window": {
      "src": "../../看窗/窗户循环.mp4",
      "label": "站在窗边看外面",
      "role": "loop",
      "dur": 10.005,
      "fps": 60
    },
    "window_out": {
      "src": "../../看窗/看窗回来.mp4",
      "label": "从窗边回来",
      "role": "out",
      "dur": 2.389,
      "fps": 60
    },
    "dreamwalk": {
      "src": "../../梦游/梦游.mp4",
      "label": "梦游了一下（彩蛋）",
      "role": "loop",
      "dur": 5.166667,
      "fps": 24
    },
    "leave": {
      "src": "assets/leave.mp4",
      "label": "往右走出门",
      "role": "in",
      "dur": 5,
      "fps": 24
    },
    "come_back": {
      "src": "assets/come_back.mp4",
      "label": "从外面走回来（坐回床上发呆）",
      "role": "in",
      "dur": 5,
      "fps": 24
    },
    "come_back_sleep": {
      "src": "assets/come_back_sleep.mp4",
      "label": "从外面走回来（躺下睡）",
      "role": "in",
      "dur": 5,
      "fps": 24
    }
  },
  "states": {
    "idle": {
      "clip": "idle",
      "label": "躺着发呆"
    },
    "phone": {
      "clip": "phone",
      "label": "看手机"
    },
    "desk": {
      "clip": "desk",
      "label": "电脑前面"
    },
    "read": {
      "clip": "read",
      "label": "在看书"
    },
    "draw": {
      "clip": "draw",
      "label": "在画画"
    },
    "window": {
      "clip": "window",
      "label": "在窗边"
    },
    "sleep": {
      "clip": "sleep",
      "label": "睡着了"
    },
    "dreamwalk": {
      "clip": "dreamwalk",
      "label": "梦游了一下"
    }
  },
  "paths": {
    "idle->phone": [
      "grab"
    ],
    "phone->idle": [
      "grab_rev"
    ],
    "idle->desk@happy": [
      "desk_happy_in",
      "desk_mid"
    ],
    "idle->desk@reluctant": [
      "desk_reluctant_in",
      "desk_mid"
    ],
    "idle->desk": [
      "desk_reluctant_in",
      "desk_mid"
    ],
    "desk->idle": [
      "desk_out"
    ],
    "idle->read": [
      "read_in"
    ],
    "read->idle": [
      "read_out"
    ],
    "idle->draw": [
      "draw_in"
    ],
    "draw->idle": [
      "draw_out"
    ],
    "idle->window": [
      "window_in"
    ],
    "window->idle": [
      "window_out"
    ],
    "idle->sleep": [
      "sleep_in"
    ],
    "sleep->idle": [
      "sleep_out"
    ],
    "desk->sleep": [
      "desk_out",
      "sleep_in"
    ],
    "read->sleep": [
      "read_out",
      "sleep_in"
    ],
    "draw->sleep": [
      "draw_out",
      "sleep_in"
    ],
    "window->sleep": [
      "window_out",
      "sleep_in"
    ],
    "phone->sleep": [
      "grab_rev",
      "sleep_in"
    ],
    "idle->dreamwalk": [
      "dreamwalk"
    ],
    "dreamwalk->idle": [],
    "dreamwalk->sleep": [
      "sleep_in"
    ]
  }
};
