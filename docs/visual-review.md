# 图文交付与视觉验收

## 从设计到验收

设计中每个需要实机画面的成功标准单独一行，例如 `- SC-1 [visual:current-1,before-1] 同一视口，图例与标题不重叠`。普通截图用 `default-frame`。Planner 通过 covers 分配标准，Controller 从设计继承视图并检查项目是否能采集。配置缺失会在派工前拦截。没有显式标记的自然语言要求仍依赖 Planner 判断。

- Designer 可在设计正文引用目标效果图。概念图、参考图和示意图描述意图，不能证明候选的实际效果。
- Planner 在需要视觉判断的任务上写明 `visualCriteria`，包括要看哪些视图、对照条件和通过标准。没有声明时不会自动要求视觉回执。重新编排时保留受影响任务原有视觉要求。
- Planner、Actor、Critic 可在正文需要的位置使用 `factory-figure` 代码块。示例为 `{"kind":"flow","title":"交付流程","items":["提交","复核"]}`。柱状图用 `kind: "bars"`，每项为标签与数值。图表数值由作者提供，需引用原始数据，渲染器不核实来源。
- Actor 提交候选后，已配置浏览器的代码任务在 Critic 评审前从该提交采集。评审读取当次回执。历史复验只供查阅，不自动变成新结论。
- 视觉模型在「模型梯度与连接」选择。新库未指定 FACTORY_VISION_MODELS 时默认 deepseek-flash。模型可选不代表本次成功收到图片。视觉子代理必须返回逐图观察，图片标注使用对应图片编号与千分坐标。回执能证明输入和回应，不能保证判断正确。

## 项目预先登记的对照

在 FACTORY_STATIC_BROWSER_PROFILE 的对应策略中可登记如下 recipe。query 必须已有 view 参数。只有需要比较时才读取已接受基线。

```json
{"variants":[{},{"view":"B"}],"read":[],"call":null,"compare":true}
```

同一策略不能同时指定 recipe 和专属浏览器步骤。没有配置时沿用原有单场景或已登记步骤。截图来自隔离路由的浏览器，不能证明通过 file 协议直接打开也能运行。性能采样需要页面实现相应相机接口，不能对任意项目自动推断。

## 已知边界

设计、计划和各次交付分别保存图件登记记录（designFigures 或 figures）。正文图片属于 illustration，流程图为 diagram，柱状图为 chart。verify 提供 capture 和 comparison，已核对的标注为 annotation。报告作者无法用插图声明实机截图。当前登记用于追溯，旧记录不回填。图表的数据来源仍需人工核对。

复验入口为 test/static-browser.test.mjs 和 test/candidate-execution.test.mjs。前者需设置 FACTORY_TEST_CHROME、FACTORY_TEST_PLAYWRIGHT。检查截图来源、基线、回执摘要、包外访问拒绝和图片编号前缀冲突。

## 可选的场景采样

项目启用浏览器 sampling 时，页面需提供已登记的 API、report() 和 setPose()。若还需记录显示层级，在受信 sampling 配置中设置 bandMethod 为页面对象上读取层级的无参方法名。原先依赖固定方法名的项目迁移时需显式配置。未设置时仍采集镜位、帧间隔和页面统计，不生成 band 字段。帧间隔不能直接解释为 GPU 耗时。
