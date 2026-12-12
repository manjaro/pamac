/*
 *  pamac-vala
 *
 *  Copyright 2016-2023 Raphaël Rochet
 *  Copyright (C) 2018-2026 Guillaume Benoit <guillaume@manjaro.org>
 *
 *  This program is free software: you can redistribute it and/or modify
 *  it under the terms of the GNU General Public License as published by
 *  the Free Software Foundation, either version 3 of the License, or
 *  (at your option) any later version.
 *
 *  This program is distributed in the hope that it will be useful,
 *  but WITHOUT ANY WARRANTY; without even the implied warranty of
 *  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *  GNU General Public License for more details.
 *
 *  You should have received a copy of the GNU General Public License
 *  along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Button} from 'resource:///org/gnome/shell/ui/panelMenu.js';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import {Extension, gettext as _, ngettext as __} from 'resource:///org/gnome/shell/extensions/extension.js';

import Pamac from 'gi://Pamac';

/* Options */
let HIDE_NO_UPDATE     = false;
let BOOT_WAIT          = 30;  // 30s
let CHECK_INTERVAL     = 1;   // 1h
let NOTIFY             = true;
let UPDATER_CMD        = "pamac-manager --updates";
let MANAGER_CMD        = "pamac-manager";

/* Variables we want to keep when extension is disabled (eg during screen lock) */
let FIRST_BOOT         = 1;
let UPDATES_PENDING    = 0;
let UPDATES_LIST       = [];
let UPDATES_NOTIFIED   = 0;   // number of updates at the last check which could notify
// a checker can not be stopped: keep only one, else the old ones go on checking
// and they trigger each other endlessly through the database lock they watch
let UPDATES_CHECKER    = null;

export default class PamacUpdateIndicatorExtension extends Extension {
	constructor(metadata) {
		super(metadata);
	}
	init() {
		String.prototype.format = Format.format;
	}
	enable() {
		this.pamacupdateindicator = new PamacUpdateIndicator(this);
		Main.panel.addToStatusArea('PamacUpdateIndicator', this.pamacupdateindicator);
	}
	disable() {
		this.pamacupdateindicator.destroy();
		this.pamacupdateindicator = null;
	}
}

const PamacUpdateIndicator = GObject.registerClass(
	{
		_TimeoutId: null,
		_FirstTimeoutId: null,
		_updateProcess_sourceId: null,
		_updateProcess_stream: null,
		_updateProcess_pid: null,
		_updateList: [],
	},
class PamacUpdateIndicator extends Button {

	_init(ext) {
		super._init(0.5);

		this.updateIcon = new St.Icon({icon_name: "pamac-tray-no-update", style_class: 'system-status-icon'});

		let box = new St.BoxLayout({ style_class: 'panel-status-menu-box' });

		box.add_child(this.updateIcon);
		this.add_child(box);

		// Prepare the special menu : a submenu for updates list that will look like a regular menu item when disabled
		// Scrollability will also be taken care of by the popupmenu
		this.menuExpander = new PopupMenu.PopupSubMenuMenuItem('');
		this.menuExpander.menu.box.style_class = 'pamac-updates-list';

		// Other standard menu items
		this.managerMenuItem = new PopupMenu.PopupMenuItem(_("Package Manager"));

		// Assemble all menu items into the popup menu
		this.menu.addMenuItem(this.menuExpander);
		this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
		this.menu.addMenuItem(this.managerMenuItem);

		// Bind some events
		this.menu.connect('open-state-changed', this._onMenuOpened.bind(this));
		this.managerMenuItem.connect('activate', this._openManager.bind(this));

		// Restore previous updates list if any
		this._updateList = UPDATES_LIST;
		this._updateStatus(false);

		if (CHECK_INTERVAL > 0) {
			UPDATES_CHECKER ??= new Pamac.UpdatesChecker();
			this._updatesChecker = UPDATES_CHECKER;
			this._updatesAvailableId = this._updatesChecker.connect('updates-available', this._onUpdatesAvailable.bind(this));
			this._applyConfig();
			this._setupWatchers();
			if (FIRST_BOOT) {
				// This won't be run again if extension is disabled/enabled (like when screen is locked)
				this._updateMenuExpander(false, _("Your system is up to date"));
				let that = this;
				this._FirstTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, BOOT_WAIT, function () {
					that._checkUpdates();
					that._FirstTimeoutId = null;
					FIRST_BOOT = 0;
					return false; // Run once
				});
			}
		}
	}

	_setupWatchers() {
		const refreshSignals = new Set([
			// broadcast by the daemon after alpm, snap and flatpak transactions
			'TransactionFinished',
			// the *TransRunFinished signals are now only sent to the client
			// which ran the transaction: kept for older daemons broadcasting them
			'TransRunFinished',
			'SnapTransRunFinished',
			'FlatpakTransRunFinished',
		]);
		this._dbusSubId = Gio.DBus.system.signal_subscribe(
			'org.manjaro.pamac.daemon',
			'org.manjaro.pamac.daemon',
			null,
			'/org/manjaro/pamac/daemon',
			null,
			Gio.DBusSignalFlags.NONE,
			(_conn, _sender, _path, _iface, signalName) => {
				if (refreshSignals.has(signalName)) {
					this._scheduleCheckUpdates();
				}
			}
		);

		try {
			const pacmanLocalDir = Gio.File.new_for_path('/var/lib/pacman/local');
			this._pacmanMonitor = pacmanLocalDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
			this._pacmanMonitor.connect('changed', () => {
				this._scheduleCheckUpdates();
			});
		} catch (e) {
			logError(e, 'pamac-updates: failed to monitor /var/lib/pacman/local');
		}
	}

	_scheduleCheckUpdates() {
		if (this._debounceTimeoutId) {
			GLib.source_remove(this._debounceTimeoutId);
			this._debounceTimeoutId = null;
		}
		this._debounceTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
			this._debounceTimeoutId = null;
			this._checkUpdates();
			return GLib.SOURCE_REMOVE;
		});
	}

	_openManager() {
		if (UPDATES_PENDING > 0) {
			Util.spawnCommandLine(UPDATER_CMD);
		} else {
			Util.spawnCommandLine(MANAGER_CMD);
		}
	}

	_applyConfig() {
		HIDE_NO_UPDATE = this._updatesChecker.no_update_hide_icon;
		this._checkShowHide();
		let that = this;
		if (this._TimeoutId) GLib.source_remove(this._TimeoutId);
		if (this._updatesChecker.refresh_period > 0) {
			// check every hour if refresh_timestamp is older than config.refresh_period
			this._TimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3600 * CHECK_INTERVAL, function () {
				that._checkUpdates();
				return true;
			});
		}
	}

	destroy() {
		if (this._updatesAvailableId) {
			this._updatesChecker.disconnect(this._updatesAvailableId);
			this._updatesAvailableId = null;
		}
		if (this._notifSource) {
			// Delete the notification source, which lay still have a notification shown
			this._notifSource.destroy();
			this._notifSource = null;
		}
		if (this._FirstTimeoutId) {
			GLib.source_remove(this._FirstTimeoutId);
			this._FirstTimeoutId = null;
		}
		if (this._TimeoutId) {
			GLib.source_remove(this._TimeoutId);
			this._TimeoutId = null;
		}
		if (this._debounceTimeoutId) {
			GLib.source_remove(this._debounceTimeoutId);
			this._debounceTimeoutId = null;
		}
		if (this._dbusSubId) {
			Gio.DBus.system.signal_unsubscribe(this._dbusSubId);
			this._dbusSubId = null;
		}
		if (this._pacmanMonitor) {
			this._pacmanMonitor.cancel();
			this._pacmanMonitor = null;
		}
		super.destroy();
	}

	_checkShowHide() {
		if (HIDE_NO_UPDATE && UPDATES_PENDING < 1) {
			this.visible = false;
		} else {
			this.visible = true;
		}
	}

	_onMenuOpened() {
		// This event is fired when menu is shown or hidden
		// Close the submenu
		this.menuExpander.setSubmenuShown(false);
	}

	_updateStatus(notify) {
		if (UPDATES_PENDING > 0) {
			// Updates pending
			this.updateIcon.set_icon_name("pamac-tray-update");
			this._updateMenuExpander(true, __( "%u available update", "%u available updates", UPDATES_PENDING ).replace("%u", UPDATES_PENDING.toString()));
			// notify again only when there are more updates, not at each check
			// nor when their number decreases during a transaction
			if (notify) {
				if (UPDATES_PENDING > UPDATES_NOTIFIED) {
					this._showNotification(
						_("Updates Available")
					);
				}
				UPDATES_NOTIFIED = UPDATES_PENDING;
			}
		} else {
			// Up to date
			this.updateIcon.set_icon_name("pamac-tray-no-update");
			this._updateMenuExpander(false, _("Your system is up to date"));
			UPDATES_NOTIFIED = 0;
			this._notification?.destroy();
		}
		this._checkShowHide();
	}

	_updateMenuExpander(enabled, label) {
		this.menuExpander.menu.box.destroy_all_children();
		if (label == "") {
			// No text, hide the menuitem
			this.menuExpander.visible = false;
		} else {
		// We make our expander look like a regular menu label if disabled
			this.menuExpander.reactive = enabled;
			this.menuExpander._triangle.visible = enabled;
			this.menuExpander.label.set_text(label);
			this.menuExpander.visible = true;
			if (enabled && this._updateList.length > 0) {
				this._updateList.forEach( item => {
					this.menuExpander.menu.box.add_child( this._createPackageLabel(item) );
				} );
			}
		}
	}

	_createPackageLabel(name) {
		return new St.Label({
			text: name,
			x_expand: true,
			style_class: 'pamac-updates-update-name'
		});
	}

	_checkUpdates() {
		this._updatesChecker.check_updates();
	}

	_onUpdatesAvailable(obj, updatesCount) {
		this._updateList = this._updatesChecker.updates_list;
		// Store the new list
		UPDATES_LIST = this._updateList;
		UPDATES_PENDING = this._updateList.length;
		this._updateStatus(NOTIFY);
	}

	_showNotification(message) {
		// Destroy previous notification if still there
		if (this._notification) {
			this._notification.destroy(MessageTray.NotificationDestroyedReason.REPLACED);
		}
		// Prepare a notification Source with our name and icon
		// It looks like notification Sources are destroyed when empty so we check every time
		if (this._notifSource == null) {
			// We have to prepare this only once
			this._notifSource = new MessageTray.Source({
				title: _("Package Manager"),
				icon: Gio.icon_new_for_string("org.manjaro.pamac.manager-symbolic"),
			});
			// Take care of not leaving unneeded sources
			this._notifSource.connect('destroy', ()=>{this._notifSource = null;});
			Main.messageTray.add(this._notifSource);
		}
		// Creates a new notification
		this._notification = new MessageTray.Notification({
			source: this._notifSource,
			//title: _("Package Manager"),
			body: message
		});
		this._notification.gicon = Gio.icon_new_for_string("pamac-tray-update");
		this._notification.addAction( _("Details") , ()=>{this._openManager();} );
		this._notification.connect('destroy', ()=>{this._notification = null;});
		this._notifSource.addNotification(this._notification);
	}

});
