#!/bin/sh
# Guest: Android's network: eth0 as Android sees it, ConnectivityService's
# networks (VALIDATED: its HTTP/HTTPS probes reached the internet), DNS.
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="nsenter -t $IPID -m -p -u -r -w"
echo "=== eth0:"; ip -o addr show dev eth0 2>&1 | cut -c1-120; ip route 2>&1 | head -4
echo "=== ethernet / connectivity:"
timeout 30 $CH /system/bin/dumpsys ethernet 2>&1 | grep -iE "interface|state|ip|eth0" | head -8 | cut -c1-200
timeout 30 $CH /system/bin/dumpsys connectivity 2>&1 | grep -E "NetworkAgentInfo|Active default network|VALIDATED|PARTIAL|captive|Validation" | head -10 | cut -c1-260
echo "=== ping gateway:"; $CH /system/bin/ping -c 2 -W 2 10.0.2.2 2>&1 | tail -2
echo "=== DNS + TCP from Android (toybox nc to connectivitycheck.gstatic.com:80):"
$CH /system/bin/sh -c 'printf "GET /generate_204 HTTP/1.0\r\nHost: connectivitycheck.gstatic.com\r\n\r\n" | timeout 20 toybox nc connectivitycheck.gstatic.com 80 | head -1' 2>&1
echo "=== link + logcat (ethernet, IpClient, DHCP):"
ip -o link show dev eth0 2>&1 | cut -c1-140
timeout 20 $CH /system/bin/logcat -d -b main,system 2>&1 | grep -iE "EthernetNetworkFactory|EthernetTracker|IpClient|DhcpClient|NetworkStack|NetworkMonitor|netd.*eth0" | tail -${NET_LOG:-25} | cut -c1-240
