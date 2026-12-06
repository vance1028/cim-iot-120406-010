# 桥下积水提示牌的沿路线兑现

下穿道路及本地提示台架。高程、液位和最大允许深度单位为厘米，通行时间为秒。没有真实道路联接。 设备、场地和交班资料均为合成数据。

用 Node.js 22.14.0。仅使用 Node.js 内置库。所有服务只监听 `127.0.0.1`，不向任何道路设备发送内容。

## 台架设备

```text
npm run device -- ultra 7320
npm run device -- float 7321
npm test
```

第二个参数为本地端口，传 0 时会报告系统分配的端口。第三个参数可指定另一份设备表。设备间独立启动和重启。帧格式见《协议》。

| 设备 | 接线 | 数据项 | 现场值顺序 | 可写 |
| --- | --- | --- | --- | --- |
| `ultra` | legacy | `water` | 液位下上界、测点号、标定号 | 否 |
| `float` | modern | `water` | 液位下上界、测点号、标定号 | 否 |
| `board` | legacy | `image` | 内容码、朝向、是否可读、写入号 | 是 |
| `readback` | modern | `read` | 看见的内容码、朝向、视点、写入号 | 否 |
| `spare-board` | modern | `image` | 东向内容码、西向内容码、朝向、写入号 | 是 |

`data/site.json` 记录场地、仪表和当前参数。`data/shift.json` 保存来自现场班次的原始观察和各使用方的来件，时间是班始后的秒数。台架启动时使用设备表的静态读数。班次文件可用于对照原始证据，设备进程接受独立的新读数。

## 值守服务

```text
# 离线域服务（不连台架，写牌命令直接登记回包）
npm run duty -- 8080

# 接入五个本地台架
npm run duty -- 8080 --ultra 7320 --float 7321 --board 7322 --readback 7323 --spare 7324
```

### 分层

```text
src/protocol/  旧款 20 字节帧与新款 JSON 行的编解码、带重连的单设备 TCP 客户端
src/domain/    纯函数领域层
  clearance.mjs  探头/人工/高程/水脊/隔离 → 整段路线水深区间与通行判定
  boards.mjs     两级确认、朝向视点匹配、备用屏状态机
src/core/      事件溯源
  event-store.mjs  追加日志，按 设备/boot/序号 为 relay 回放去重
  clock.mjs        班始秒与 16 位回绕 tick 的换算和时钟误差容忍
  duty-service.mjs 证据入库、判定、提示发布与查询的门面
src/runtime/   DeviceGateway：把命令翻译成真实 TCP 读写
src/server.mjs 班组 HTTP 台架；src/main.mjs 为启动入口
```

### 领域纪律

- **两类探头失效模式**：低位探头被污泥覆盖时，读数只能给水深下界、上界开放；浮尺在强流中晃到邻近格时，读数不能归因到单格。两者用 `POST /sensor-flags` 切换。
- **采样时刻与标定**：每条观测带各自 `referenceAt`、`boot`、`tick`、标定号；重启后旧 boot 样本不再担保当前水位。tick 是 16 位回绕值，跨 boot 不能仅凭 tick 反推绝对班始秒。
- **泵只证明动作**：`POST /pump` 单独留痕，不进入水位证据；从排口到绕行拐点的水位不会同时下降。
- **人工测线只证明走过的格子**：`POST /surveys` 收紧对应格的上界，超过 `surveyTtlSeconds`（默认 60 秒）后只作背景。
- **水脊与隔离**：相邻点间的高水脊加在段包络上界；`POST /barriers` 的临时隔离直接关闭对应分段。
- **两级确认**：写牌回包只构成串口确认（`serial-only`）；独立 `readback` 在期望视点看到同内容同朝向才是屏前可读（`readable`）。写入号作为内容核对项，不作为匹配前置过滤键。
- **承诺覆盖**：提示有效期取 `max(请求 expiry, 发布时刻 + 路线通行秒)`，保证看到提示的车辆能走到掉头台；不足时 `obligationGap` 留痕。
- **备用屏单用途**：移动需 11–21 秒且定向确认前不能承担任何用途；验证一头路径与断线期间维持另一侧提示互斥，换用途必须重新 `spare-move`。
- **独立人行段可先发**：与车行进路无关的 `walk` 路线在车行关闭时可独立发布。
- **降级可解释**：试查只缩窄一处水深仍不能通行时，`/recheck` 给出 `pedestrian-only` 或 `turn-to-platform` 选项及依据，`/downgrade` 记录新消息与变化分段。

### HTTP 命令（均为 POST，JSON 请求体）

| 路径 | 用途 |
| --- | --- |
| `/observations` `/surveys` `/forecasts` `/pump` `/barriers` | 证据与现场事件录入 |
| `/sensor-flags` | 标记/取消污泥、强流摆动 |
| `/routes` | 录入新路线（高程误差、允许车型、分段秒数、掉头点） |
| `/advisory-requests` | 登记提示请求（编号唯一） |
| `/evaluate` `/recheck` | 路线判定与复核（含有限通行选项） |
| `/legacy-write` `/spare-write` | 写牌；联网时走真实 TCP，离线时直接登记回包 |
| `/readback` | 拉取/登记屏前读回 |
| `/spare-move` `/spare-role` `/downgrade` | 备用屏移动定向、用途指派、降级 |
| `/commitments` `/basis` `/actions` `/events` | 承诺状态、原提示依据、未完成现场动作、完整事件流 |
| `/devices` | 联网时 `poll`/`inject`/`restart` 单台架 |

`GET /health` 返回服务与各台架连接状态。

### 一次完整轮次

1. `/devices` 注入两个探头的涨水读数 → `/evaluate` 得西口 `closed`。
2. 登记泵动作，判定不变（泵不改变水位证据）。
3. 注入退水读数、重启 ultra（新 boot）→ 东口 `open`。
4. `/advisory-requests` 登记请求 → `/legacy-write` 真实写牌，状态 `serial-only`。
5. 让 readback 台架显示同内容后 `/readback`，状态转 `readable`。
6. 断开 board 台架演练局部断线：旧牌写入被拒；备用屏 `/spare-move` 定向后 `/spare-role` 受理，`/spare-write` 维持另一侧提示。
7. `/recheck` 复核变化分段；仍不通行时按 `/downgrade` 降为有限通行。
8. `/basis` 与 `/actions` 保留原提示依据、复核了哪一段、当前未完成的现场动作。

## 测试

```text
npm test
```

- `test/clearance.test.mjs` 水深区间、污泥、强流、人工测线保鲜、隔离、boot 过滤
- `test/boards.test.mjs` 两级确认、视点匹配、备用屏状态机
- `test/clock-store.test.mjs` tick 回绕换算、relay 去重
- `test/duty-service.test.mjs` 事件溯源的完整值班轮次
- `test/integration.test.mjs` 真实 TCP 台架：降雨退水轮次、局部断线、重连与重启
- `test/http-server.test.mjs` HTTP 路由、离线写牌与查询
