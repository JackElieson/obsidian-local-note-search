# Home Network

## Router
The wireless access point sits on channel 36. Guest devices go on a separate network that cannot see the file server.

## Remote access
Use the mesh VPN to reach the house from outside instead of opening ports on the firewall.

```bash
# show which devices are connected
vpn status
```

## Backups
The file server takes a snapshot every night and copies it to a second disk.
