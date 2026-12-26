using LlmWiki.OutlookConnector;
using LlmWiki.PluginSdk;

var host = new PluginWorkerHost(new OutlookConnectorPlugin());
return await host.RunAsync();
