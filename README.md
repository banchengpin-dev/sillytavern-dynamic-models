# SillyTavern 动态模型目录

适配原版 SillyTavern 1.19.0。仓库同时包含前端扩展和服务端插件。支持 Claude、GPT、Gemini（AI Studio / Vertex AI）、DeepSeek、MiniMax、Kimi、Grok 和 GLM。

在 SillyTavern 根目录运行 npm run plugins:install -- https://github.com/banchengpin-dev/sillytavern-dynamic-models.git，启用 config.yaml 中的 enableServerPlugins，再重启酒馆。在扩展面板用同一个仓库地址安装前端部分并刷新。服务端可用后，插件才接管模型菜单。

打开模型下拉时优先显示包内预置或缓存。有凭据且缓存过期时后台查询。反向代理模式显示预置，目录请求使用厂商固定接口。插件沿用酒馆保存的 API Key 和模型选择。连接测试由「发送测试消息」完成。

卸载前端扩展并刷新页面即可恢复原生模型菜单。完整卸载还需移除服务端插件并重启；是否关闭服务端插件支持取决于是否使用其他服务端插件。

基于 Quirlune 的 Dynamic Model Discovery（https://github.com/Quirlune/sillytavern-dynamic-models），保留原 MIT 许可。
