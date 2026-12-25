# 傾きを測って水準器のように表示する（accel_tilt_level）

AP03 STM32とAI05 Env Sensorsを接続し、LIS2DW12で測った重力の向きから基板の傾きを求めます。**傾斜角とX・Y方向の傾きを1秒に10回シリアル出力し、PCのブラウザーで水準器のように表示**します。置いた姿勢を0°にする機能と、しきい値を超えたら「傾いた」と判定する機能があります。既存の`accel_wakeup`、`accel_shock_fifo`とは独立したPlatformIOプロジェクトです。

棚・機器・ポールなどの傾き監視や、水平出しの確認に応用できます。

## 測定の内容

| 項目 | 初期設定 |
| --- | --- |
| CPU | AP03 STM32（`leafony_ap03`） |
| センサ | LIS2DW12、I2C `0x18`（`0x19`も検出） |
| I2C | SDA=PB9（D14）、SCL=PB8（D15）、400 kHz |
| 割り込み | 使用しません（D3は未使用） |
| 測定 | 50 Hz、高性能・低ノイズ、±2 g |
| 平滑化 | MCU側の1次ローパス、時定数0.25秒 |
| 出力 | 10回/秒、115200 bps、8N1 |
| 傾きの判定 | 傾斜角5.0°以上で`tilted`、4.0°以下で`level`に戻る |
| 移動中の判定 | 合成加速度が1 gから0.08 g以上ずれる、または平滑値から0.05 g以上離れる |

Leafony Busで接続すれば追加配線は不要です。3.3 VとAP03側のI2Cプルアップを使用します。I2C `0x18` が重複するAX06は同時接続しないでください。

出力する角度は3種類です。静止時の加速度（重力）を`(gx, gy, gz)`として計算します。

| 列 | 意味 | 計算式 |
| --- | --- | --- |
| `incline_deg` | 傾斜角。基板面が水平からどれだけ傾いているか（0〜180°、向きは問わない） | `atan2(√(gx²+gy²), gz)` |
| `tilt_x_deg` | X軸の水平面からの角度。X軸の＋側が上がると正（−90〜+90°） | `atan2(gx, √(gy²+gz²))` |
| `tilt_y_deg` | Y軸の水平面からの角度。Y軸の＋側が上がると正（−90〜+90°） | `atan2(gy, √(gx²+gz²))` |

**加速度センサで分かるのは、静止しているときの重力の向きだけです。** 基板を動かしている間は重力以外の加速度が加わり、角度を正しく求められません。このサンプルはその区間を`moving`と出力し、静止して約1秒たつまで`level`／`tilted`の判定を更新しません。また、鉛直軸まわりの回転（水平に置いたまま回す動き）は検出できません。

X・Y軸の向きは、基板上のLIS2DW12の実装向きで決まります。実機を傾けて、どちら側を上げるとどの値が正になるかを確認してください。

## 1. ビルド・書き込み

VS Codeではこの`platformio/accel_tilt_level/`フォルダーを開きます。Arduinoの`Wire`を使い、追加のセンサライブラリは不要です。

以下はリポジトリのルートから実行します。

```sh
pio run -d platformio/accel_tilt_level
pio device list
```

シリアルモニターやビューアの接続を閉じ、AP03を**Program側にしてReset**を押してから書き込みます。

```sh
pio run -d platformio/accel_tilt_level -t upload --upload-port /dev/cu.usbserial-XXXX
```

ポートは実機に合わせて変更してください。Windowsでは`COM3`などを指定します。書き込み後は**Run側へ戻します**。

## 2. ビューアを開く

Python 3でローカルサーバーを起動します。Pythonパッケージやnpmパッケージの追加は不要です。

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory platformio/accel_tilt_level/viewer
```

PC版ChromeまたはEdgeで **<http://127.0.0.1:8765/>** を開きます。Windowsで`python3`が見つからない場合は`python`を使用してください。

1. 「シリアル接続」を押して、AP03を接続したUSBシリアルポートを選びます。
2. AP03がRun側であることを確認します。Resetを押した場合は、起動後1秒間（「準備中」の間）基板を静止させます。
3. 基板を傾けると、泡が高くなっている側へ動き、傾斜角とX・Y方向の角度が更新されます。
4. 机や取り付け面に置いた姿勢を基準にしたいときは、静止させて「この姿勢を0°にする」を押します。

ビューアには次の機能があります。

- 水準器の表示。目盛りの範囲（±5°／±10°／±30°／±90°）と、基板の置き方に合わせた表示の向き（90°単位）を選べます
- 状態の表示（準備中・水平・傾いています・移動中）と、しきい値の破線
- 直近60秒のグラフ。移動中と起動直後の区間は灰色で示します
- 最新10分（6000行）のCSV保存
- 「デモを見る」による、接続なしの表示確認（生成した動きであり実機測定ではありません）

![デモ表示中のビューア](images/tilt-level-viewer.png)

「デモを見る」で表示した画面です。**実機で測定した値ではありません。**

記録はブラウザーのメモリー内だけに保持します。ページを閉じる前に必要な記録をCSVで保存してください。データを外部へ送信する処理や外部CDNはありません。シリアル接続に対応しないブラウザーでも、デモは利用できます。

## 3. シリアル出力だけで確認する

ブラウザーのシリアル接続と同時にポートを開くことはできません。ビューアを切断してから実行してください。

```sh
pio device monitor -d platformio/accel_tilt_level --port /dev/cu.usbserial-XXXX --baud 115200
```

起動時に設定を1行出力し、続けて測定値を100 msごとに出力します。以下は書式の説明用の例です。

```text
# tilt_info,odr_hz=50,range_g=2,report_hz=10,alarm_deg=5.0,hysteresis_deg=1.0,zero=0,source=hardware
time_ms,x_g,y_g,z_g,tilt_x_deg,tilt_y_deg,incline_deg,state
1100,0.0012,-0.0031,0.9987,0.07,-0.18,0.19,settling
...
2100,0.0013,-0.0030,0.9988,0.07,-0.17,0.19,level
2200,0.0874,-0.0029,0.9950,5.02,-0.17,5.02,tilted
```

`x_g`〜`z_g`は平滑化後の加速度で、0°の基準を設定しても変わりません。角度の3列は0°の基準を反映した値です。`state`は`settling`（起動後1秒）、`level`、`tilted`、`moving`のいずれかです。`time_ms`は起動後の経過時間で、Resetすると0に戻ります。

シリアルモニターから1文字送ると、次の操作ができます。改行は不要です。

| 送る文字 | 動作 | 応答 |
| --- | --- | --- |
| `z` | いまの姿勢を0°にする | `# zero_set,x_g=...,y_g=...,z_g=...`。静止していないときは`# zero_rejected,reason=moving`など |
| `r` | 0°の基準を解除し、水平基準に戻す | `# zero_cleared` |
| `i` | 設定の行をもう一度出力する | `# tilt_info,...`と列名 |

0°の基準はRAMにだけ保持します。Resetや電源の入れ直しで水平基準に戻ります。

I2Cの読み取りに失敗した場合や、0.5秒間新しい測定値が来ない場合は`# fatal,reason=...`を出力して停止します。接続を確認してResetを押します。

## 精度と0°の基準

LIS2DW12には、加速度0 gのときの出力のずれ（ゼロgオフセット、データシートの代表値で±20 mg）があります。20 mgは角度にして約1.1°に相当するため、**水平に置いても0°と表示されるとは限りません。** 表示される角度は絶対的な水平を保証するものではなく、目安として扱ってください。

「この姿勢を0°にする」は、そのときの重力の向きを基準として覚え、以後は**基準からどれだけ傾いたか**を出力します。オフセットや取り付けの傾きを含めて打ち消せるので、「設置したときから傾きが変わったか」を見る用途に向いています。傾いた面に設置した場合も同じように使えます。

- 0°を設定した後の`incline_deg`は、基準の姿勢からの角度です。傾いた向きは問いません。
- `tilt_x_deg`／`tilt_y_deg`は、基準の姿勢を水平とみなすように最短の回転で補正してから計算します。大きく傾いた姿勢を基準にすると、X・Yの向きは基板の軸と一致しなくなります。
- 温度による変化（代表値±0.2 mg/°C）は補正していません。

分解能の目安は、±2 g・14ビットで1カウント0.244 mg、水平付近で約0.014°です。

## 変更箇所

`src/Lis2dw12Tilt.h`がセンサ設定と読み出し、`src/TiltEstimator.h`が平滑化・角度計算・判定、`src/main.cpp`が出力とコマンド受付を担当します。

| 変更したい内容 | 場所 |
| --- | --- |
| 「傾いた」と判定する角度、戻る角度 | `src/main.cpp`の`kAlarmDeg`、`kHysteresisDeg` |
| 出力の間隔 | `src/main.cpp`の`kReportIntervalMs` |
| 平滑化の強さ | `src/TiltEstimator.h`の`kFilterAlpha`（小さいほど滑らかで、応答は遅くなる） |
| 移動中とみなす条件、保持時間 | `src/TiltEstimator.h`の`kMagnitudeToleranceG`、`kDeviationToleranceG`、`kMovingHoldSamples` |

振動のある場所では`moving`が続くことがあります。その場合は`kDeviationToleranceG`を大きくし、`kFilterAlpha`を小さくしてください。測定レートを変える場合は、センサのレジスタ値と`TiltEstimator::kOutputDataRateHz`を一緒に変更します。

このサンプルではMCUのSleep／Stopは使用しません。電池で長期間監視する場合は、測定レートを下げて低消費電力モードにする、傾きの変化を`accel_wakeup`のような割り込みで受ける、といった構成を別途検討してください。

## ホスト側の検証

受信データの解析と水準器の表示位置のテストは、Node.js 18以降で実行できます。

```sh
node --test platformio/accel_tilt_level/viewer/tilt.test.mjs
```

角度計算・判定とI2Cドライバーは、センサを模擬してホスト上で検証できます。macOSのClangでは次のコマンドで実行します。

```sh
clang++ -std=c++17 -Wall -Wextra -Werror \
  -fsanitize=address,undefined \
  -Iplatformio/accel_tilt_level/tests \
  -Iplatformio/accel_tilt_level/src \
  platformio/accel_tilt_level/tests/host_test.cpp \
  -o /tmp/ai05-tilt-level-host-test
/tmp/ai05-tilt-level-host-test
```

角度の計算式、平滑化、しきい値とヒステリシス、移動中の判定と保持、0°の基準の設定・解除・拒否、レジスタ設定、I2Cエラーの扱いを確認します。ホストテストやデモ表示は実機での測定確認を代替しません。

## 参考資料

- [LIS2DW12データシート：出力換算、ゼロgオフセット、動作モード](https://www.st.com/resource/en/datasheet/lis2dw12.pdf)
- [ST AN5038：LIS2DW12の動作モードとフィルター](https://www.st.com/resource/en/application_note/an5038-lis2dw12-alwayson-3axis-accelerometer-stmicroelectronics.pdf)
- [センサの基本的な読み出しサンプル](../read_sensors/README.md)
- [動き検出割り込みサンプル](../accel_wakeup/README.md)
