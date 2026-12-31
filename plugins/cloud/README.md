# Cloud Access Plugin for Scrypted

1. Log into Scrypted Cloud using the login button.
2. This Scrypted server is now available at https://home.scrypted.app.

## How It Works

The Forwarding Mode setting and the Cloudflare tunnel work together to provide two types of reachability:

- **Direct reachability** — `UPNP`, `Router Forward`, and `Custom Domain` expose this server directly to the internet. `UPNP` reserves a port on the router automatically, `Router Forward` uses a port forwarded manually, and `Custom Domain` publishes a hostname through your own reverse proxy. The resulting address and port are registered with Scrypted Cloud.
- **Cloud Forward reachability** — `Cloud Forward Only` (or `Default`, which currently behaves the same) opens no port on the router. Instead, the Cloudflare tunnel, enabled by default under the Cloudflare settings, provides a public hostname that proxies through this plugin to the Scrypted server, and Scrypted Cloud registers that hostname for remote access.

The Cloudflare tunnel is controlled independently by the Cloudflare setting: disabling it does not change the Forwarding Mode, and changing the Forwarding Mode does not start or stop the tunnel.

See below for additional recommendations.

## Port Forwarding

The network's router must configure an external port, the `From Port`, to the send traffic to the `Forward Port` on this server. These ports have random defaults that can be seen in the plugin Settings, and can be changed if preferred. Ports 10443 and 10444 are already being used by Scrypted itself, and should not be used. Choose another port, like 11443.

### What You'll Need
- Access to your router's settings (usually through a web browser).
- Ability to change settings on your host machine's firewall (like ufw for Linux or Windows Firewall for Windows).

### Step-by-Step Instructions

1. **Port Configuration**
   - For simplicity, use the same port number (e.g 11443) for both "From Port" and "Forward Port" fields in the Scrypted Cloud plugin settings General tab.
   
2. **Access Your Router Settings**  
  - Open your web browser and go to your router's login page. You may need the router's IP address, username, and password.  
    > If you're not sure how to do this, [find the guide specific to your router here](https://portforward.com/router.htm).

3. **Navigate to Firewall or Port Forwarding Section**  
  - Once logged in, find the section that deals with "Firewall" or "Port Forwarding". It could be under tabs like "Advanced," "NAT," or "Security."
  
4. **Set Up Port Forwarding Rule**
    - Use the port number you chose in Step 1 (e.g 11443) to set up a new Port Forwarding rule on your router.

5. **Change Port Forwarding Mode in Scrypted**
    - Go back to Scrypted and navigate to the "General" tab in the Cloud plugin.
    - Select "Router Forward" from the "Forwarding Mode" dropdown menu.

6. **Save Your Settings**
    - Don't forget to save your changes in both your router and in Scrypted.

7. **Reload Plugin**
    - After all configuration is complete, Reload Cloud Plugin to ensure the new settings are applied.

6. **Test Your Setup**
    - In the Scrypted Cloud plugin settings, find and click the `Test Port Forward` button under the `Advanced` Settings tab. This will confirm if everything is set up correctly.

### Firewall Configuration
Make sure your host machine’s firewall isn't blocking the port you've chosen. You may need to create an 'allow' rule for this port in your host's firewall settings.

## Custom Domains

Custom Domains can be used with the Cloud Plugin.

Set up a reverse proxy to the https Forward Port shown in settings.

## Cloudflare Tunnels

Scrypted Cloud automatically creates a login free tunnel for remote access.

The following steps are only necessary if you want to associate the tunnel with your existing Cloudflare account to manage it remotely.

1. Navigate to the Cloud Plugin's Cloudflare Settings.
2. Enter the Cloudflare subdomain, e.g. `scrypted.example.org`.
3. Open the authorization link printed in the Log in a browser.
4. Log in to Cloudflare if prompted. Then open the authorization link again.
5. Select the domain for the specified the subdomain.
6. Authorization should now be complete.

::: info
Visiting the authorization link twice as directed in the above instructions may be necessary. Cloudflare will not prompt a with a list of domains unless the browser session is already logged in.
:::

## How Scrypted DNS and HTTPS Work

Scrypted gives every server its own unique address under `client.scrypted.io`. When your browser is on the same network as your server, or connecting to it directly over the internet, it can use that address to reach your server directly instead of going through Scrypted Cloud. This keeps local and direct connections fast and private.

`client.scrypted.io` is on the Public Suffix List, a browser security standard that treats each server's address as its own separate website. That means cookies, logins, and other browser data for one Scrypted server stay isolated from every other Scrypted server. A browser cannot accidentally share or leak that information between different servers.

HTTPS is handled by your own Scrypted server. The Cloud plugin automatically obtains and renews a trusted wildcard certificate from Let's Encrypt for your server's address, and stores the certificate and its private key on that server. Scrypted Cloud never receives the private key and does not act as the HTTPS endpoint for these direct connections. Your server manages and presents its own certificate, and your browser verifies it directly, keeping your encrypted traffic between your browser and your Scrypted server. When you use port forwarding, the same certificate also provides free, trusted HTTPS for your server's external address, so direct remote connections do not require purchasing or managing a separate certificate.
