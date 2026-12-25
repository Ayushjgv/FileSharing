const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const net = require('net');

const execFileAsync = promisify(execFile);

function tailscaleCommand() {
    if (process.env.TAILSCALE_CLI) return process.env.TAILSCALE_CLI;
    if (process.platform === 'win32') {
        const installLocations = [
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
            path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe')
        ];
        const installedCli = installLocations.find(location => fs.existsSync(location));
        if (installedCli) return installedCli;
    }
    return process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
}

async function listOnlinePeers(port) {
    let result;
    try {
        result = await execFileAsync(tailscaleCommand(), ['status', '--json'], {
            windowsHide: true,
            timeout: 8000,
            maxBuffer: 1024 * 1024
        });
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Error('Tailscale CLI was not found. Install Tailscale and sign in on this PC.');
        }
        if (error.killed) {
            throw new Error('Timed out while checking Tailscale status.');
        }
        throw new Error(`Could not read Tailscale status: ${error.message}`);
    }

    let status;
    try {
        status = JSON.parse(result.stdout);
    } catch (error) {
        throw new Error(`Tailscale returned invalid status data: ${error.message}`);
    }

    return parseTailscaleStatus(status, port);
}

function parseTailscaleStatus(status, port) {
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
        throw new Error('Tailscale returned an invalid status structure.');
    }
    if (status.BackendState !== 'Running') {
        throw new Error(`Tailscale is not connected (state: ${status.BackendState || 'unknown'}). Sign in and connect this PC to your tailnet.`);
    }

    const selfAddresses = status.Self && Array.isArray(status.Self.TailscaleIPs)
        ? status.Self.TailscaleIPs
        : [];
    const selfIp = selfAddresses
        .find(address => net.isIPv4(address));
    const self = {
        ip: selfIp || '',
        name: String(status.Self && (status.Self.DNSName || status.Self.HostName) || 'This device').replace(/\.$/, '')
    };
    const peers = Object.values(status.Peer || {})
        .filter(peer => peer && peer.Online)
        .map(peer => {
            const addresses = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : [];
            const ip = addresses.find(address => {
                if (!net.isIPv4(address)) return false;
                const octets = address.split('.').map(Number);
                return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
            });
            if (!ip) return null;
            return {
                ip,
                port,
                name: String(peer.DNSName || peer.HostName || ip).replace(/\.$/, ''),
                hostName: String(peer.HostName || peer.DNSName || ip).replace(/\.$/, '')
            };
        })
        .filter(Boolean)
        .sort((left, right) => left.name.localeCompare(right.name));
    return { self, peers };
}

module.exports = { listOnlinePeers, parseTailscaleStatus };
