## Remnawave Backend

Backend for Remnawave Panel.

Learn more about Remnawave Panel [here](https://docs.rw/).

## VLESS compatibility in Xray JSON subscriptions

Generated VLESS outbounds use flat settings by default. To serve `settings.vnext`
to older clients, set `responseModifications.vlessOutboundFormat` to `"legacy"`
on their Subscription Response Rule. Place the rule before any broader match
and replace the example User-Agent with the one your client sends.

```json
{
  "name": "Older VLESS clients",
  "enabled": true,
  "operator": "AND",
  "conditions": [
    {
      "headerName": "user-agent",
      "operator": "EQUALS",
      "value": "Example/1",
      "caseSensitive": true
    }
  ],
  "responseType": "XRAY_JSON",
  "responseModifications": {
    "vlessOutboundFormat": "legacy"
  }
}
```

Omit `vlessOutboundFormat` or set it to `"flat"` for modern clients. The setting
applies to generated hosts, including `injectHosts`. Host Mapper paths must match
the selected format. Static outbounds in templates are left unchanged.

Use the base subscription URL for rule matching. Explicit `/json` and `/v2ray-json`
paths bypass response rules and keep the flat format.

# Contributors

We ❤️‍🔥 contributors! If you'd like to contribute, please check out our [Contributing Guidelines](CONTRIBUTING.md) and feel free to submit a pull request or open an issue.

Check [open issues](https://github.com/remnawave/panel/issues) to help the progress of this project.

<p align="center">
Thanks to the all contributors who have helped improve Remnawave:
</p>
<p align="center">
<a href="https://github.com/remnawave/backend/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=remnawave/backend" />
</a>
</p>
