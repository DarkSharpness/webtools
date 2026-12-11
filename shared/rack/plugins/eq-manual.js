// User manual of the parametric EQ (shown by the "i" button in its card;
// see shared/rack/manual.js). UI language: Chinese, with the English names
// the UI uses for channels and filter types.
export const EQ_MANUAL = `
<p>参数均衡器用若干个<b>频段</b>调整不同频率的音量。图的横轴是频率（15 Hz – 30 kHz），纵轴是增益；白色曲线是所有频段叠加后的总响应，背后是实时频谱。</p>

<h3>添加、移动、删除频段</h3>
<table>
<tr><td>双击图</td><td>在该位置添加频段：50 Hz 以下为 Low Cut，10 kHz 以上为 High Cut，其他为 Bell。在 0 dB 线附近（有小圆点提示）双击，增益正好是 0 dB。</td></tr>
<tr><td>双击琴键</td><td>在这个音的频率上添加频段。</td></tr>
<tr><td>拖动圆点</td><td>左右改频率，上下改增益（Low/High Cut 上下改共振）。拖到 0 dB 附近会吸附；按住 Shift 精细调整、不吸附。</td></tr>
<tr><td>拖动琴键上的标记</td><td>左右移动频段，对齐到琴键；按住 Shift 自由、精细移动。</td></tr>
<tr><td>滚轮（在圆点上）</td><td>改 Q；Low/High Cut 上改斜率。按住 Shift 精细调整。</td></tr>
<tr><td>Alt + 单击圆点</td><td>增益归零。</td></tr>
<tr><td>右键圆点 / Delete 键</td><td>删除频段。</td></tr>
<tr><td>单击空白处</td><td>取消选择。</td></tr>
</table>

<h3>信息框</h3>
<p>鼠标停在圆点上或选中频段时，旁边会出现信息框，可以直接编辑这个频段：</p>
<ul>
<li><b>开关</b>：暂时关掉这个频段。</li>
<li><b>类型图标</b>：点击换类型（Bell、Low/High Shelf、Tilt Shelf、Flat Tilt、Low/High Cut、Band Pass、Notch）。</li>
<li><b>频率 / 音名 / 增益 / Q</b>：上下拖动数值调整（Shift 精细），双击输入，Alt + 单击恢复默认。频率可输入 <code>440</code>、<code>1.5k</code>，也可输入音名加音分，如 <code>G5+10</code>、<code>Bb3 −20</code>。</li>
<li><b>斜率</b>：点击打开菜单，选 dB/oct；切除还可选 Brickwall（砖墙，最陡）。</li>
<li><b>声道</b>：见下文。</li>
<li><b>监听</b>（耳机图标）与<b>删除</b>。</li>
</ul>

<h3>滤波器类型</h3>
<table>
<tr><td>Bell</td><td>在中心频率附近提升或衰减；Q 越大越窄。</td></tr>
<tr><td>Low / High Shelf</td><td>把某个频率以下 / 以上整体提升或衰减；频率处是一半的增益。Q 大于 1 时在拐角处出现一个小凸起和凹陷。</td></tr>
<tr><td>Low / High Cut</td><td>切掉某个频率以下 / 以上；斜率越大越陡。Q = 1 时没有共振，更大时在截止频率附近出现共振峰。</td></tr>
<tr><td>Tilt Shelf</td><td>以频率为支点的跷跷板：一侧提升、另一侧衰减同样的量（增益 +3 dB 即高频 +3、低频 −3），支点处不变。用来整体调亮或调暗，同时保持中频响度；斜率越小过渡越宽。</td></tr>
<tr><td>Flat Tilt</td><td>整个频段一条斜直线，经过支点处的 0 dB，没有拐角。增益是离支点 5 个倍频程处的电平，信息框里同时显示每倍频程多少 dB（增益 +3 dB ≈ 0.6 dB/oct）。没有 Q 和斜率。</td></tr>
<tr><td>Band Pass</td><td>只保留中心一段，中心正好 0 dB，两侧按斜率切掉；Q 越大越窄。电话、收音机等特效，或者只留某一段来听。</td></tr>
<tr><td>Notch</td><td>在中心频率处挖一个很深的窄坑，用来去掉啸叫、嗡声等单一频率。</td></tr>
</table>
<p>Q 在 6 dB/oct 的切除和搁架、以及 Brickwall 切除上不起作用，这时会变灰。</p>
<p>两种倾斜都用于整体音色的微调：混音总线或母带上一般只用 0.5 – 2 dB，超过约 3 dB 就会明显变成效果。Tilt Shelf 主要动支点两侧，Flat Tilt 均匀地动整个频段（包括中频）。</p>

<h3>声道：Stereo / Left / Right / Mid / Side</h3>
<p>每个频段可以只处理一部分信号：</p>
<ul>
<li><b>Stereo</b>：两个声道都处理（默认）。</li>
<li><b>Left / Right</b>：只处理左或右声道。</li>
<li><b>Mid</b>：只处理中间（M = (L + R) / 2，两个声道共有的部分，比如人声、贝斯、底鼓）。</li>
<li><b>Side</b>：只处理两侧（S = (L − R) / 2，左右不同的部分，比如混响、宽声像的乐器）。</li>
</ul>
<p>非 Stereo 的频段会用彩色圆点表示，并为该声道画一条彩色曲线（Stereo 频段加上它自己的频段）。</p>

<h3>监听</h3>
<p>按住信息框或控制台里的耳机按钮，只听这个频段作用的那部分频率：Bell、Notch 和 Band Pass 听它的频带，Shelf 和 Cut 听它影响的那一侧，两种倾斜听被提升的一侧。按住时左右拖动可以扫频，寻找刺耳或发闷的频率；松开即停止。图上被滤掉的部分会变暗，亮着的就是听到的部分。</p>
<p>Left / Right 频段只在对应一侧听到；Side 频段按它在立体声里的样子播放（左 +S，右 −S），听起来空洞、在单声道音箱上会消失，这是正常的。</p>

<h3>琴键与基准音高</h3>
<p>图下方的琴键与频率轴对齐，方便按音高找频率。顶部的 <b>A4 =</b> 设置基准音高（400 – 480 Hz，默认 440 Hz），琴键、音名和吸附都按它计算；整个网站共用这个设置。</p>

<h3>控制台</h3>
<p>琴键下方的「控制台」默认收起，展开后用旋钮编辑选中的频段：上一个 / 下一个、开关、类型、斜率、声道、频率、增益、Q、监听、删除。</p>

<h3>输出</h3>
<p>顶部右侧的「输出」按钮打开输出面板：</p>
<ul>
<li><b>两个增益</b>：L/R 或 M/S（可切换）。链接按钮打开时两者一起移动，相当于一个总输出增益；关闭时可分别设置，用来调平衡或立体声宽度。</li>
<li><b>增益缩放</b>：按比例放大或缩小所有 Bell 和 Shelf 的增益（−200 % – 200 %，负值为反向），圆点位置不变，曲线显示缩放后的结果。适合整体调节 EQ 的力度。</li>
</ul>

<h3>其他</h3>
<ul>
<li><b>显示范围</b>：纵轴的 dB 范围。</li>
<li><b>图的高度</b>：拖动琴键下方的把手；双击输入，Alt + 单击恢复默认。</li>
<li><b>预设</b>：卡片标题栏的预设菜单可保存、载入、删除预设；预设不包括图的高度等显示设置。</li>
<li><b>右侧表头</b>：显示这个插件的输出电平；右键可切换峰值、真峰值、VU、响度等模式。</li>
</ul>
`;
