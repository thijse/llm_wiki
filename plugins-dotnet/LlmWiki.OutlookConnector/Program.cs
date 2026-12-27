using LlmWiki.OutlookConnector;
using LlmWiki.PluginSdk;

var isMeetings = args.Any(a => string.Equals(a, "--mode=meetings", StringComparison.OrdinalIgnoreCase)) ||
                 (args.Length >= 2 &&
                  string.Equals(args[0], "--mode", StringComparison.OrdinalIgnoreCase) &&
                  string.Equals(args[1], "meetings", StringComparison.OrdinalIgnoreCase));

ILlmWikiPlugin plugin = isMeetings
    ? new OutlookMeetingsPlugin()
    : new OutlookConnectorPlugin();

var host = new PluginWorkerHost(plugin);
return await host.RunAsync();
