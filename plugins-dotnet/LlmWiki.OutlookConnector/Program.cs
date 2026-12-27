using LlmWiki.OutlookConnector;
using LlmWiki.PluginSdk;

static string ReadMode(string[] cliArgs)
{
    for (var i = 0; i < cliArgs.Length; i++)
    {
        if (cliArgs[i].StartsWith("--mode=", StringComparison.OrdinalIgnoreCase))
        {
            return cliArgs[i]["--mode=".Length..].Trim().ToLowerInvariant();
        }
        if (string.Equals(cliArgs[i], "--mode", StringComparison.OrdinalIgnoreCase) && i + 1 < cliArgs.Length)
        {
            return cliArgs[i + 1].Trim().ToLowerInvariant();
        }
    }
    return "mail";
}

ILlmWikiPlugin plugin = ReadMode(args) switch
{
    "meetings" => new OutlookMeetingsPlugin(),
    "people" => new OutlookPeoplePlugin(),
    _ => new OutlookConnectorPlugin()
};

var host = new PluginWorkerHost(plugin);
return await host.RunAsync();
