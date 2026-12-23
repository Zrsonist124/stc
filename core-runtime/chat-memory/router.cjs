// 兼容占位：新版 App 的 CoreUpdater 会检查 memory-engine/router.cjs 是否存在，
// 但实际运行时（server-wrapper.cjs / stctrl-runtime.cjs / memory-service.cjs）
// 直接加载 ./chat-memory/engine.cjs，不会调用本文件。保留它是为了让核心包的
// 目录形状与新版本一致。
module.exports = require('./engine.cjs');
