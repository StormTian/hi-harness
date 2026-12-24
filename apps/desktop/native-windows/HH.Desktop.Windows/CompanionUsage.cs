using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace HH.Desktop.Windows;

internal sealed partial class CompanionWindow
{
    private readonly Border usage = new() {
        Background = Brushes.White, BorderBrush = PanelLine, BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(15), Width = 292, Padding = new Thickness(13),
        HorizontalAlignment = HorizontalAlignment.Center, Visibility = Visibility.Collapsed
    };
    private readonly DispatcherTimer countdown = new() { Interval = TimeSpan.FromMinutes(1) };
    private readonly ComboBox filter = new() { MaxWidth = 120, FontSize = 11 };
    private readonly StackPanel balances = new();
    private readonly TextBlock usageTitle = PanelText("", 12, FontWeights.SemiBold);
    private readonly TextBlock updated = PanelText("", 10, FontWeights.Normal, PanelMuted);
    private CancellationTokenSource? usageRequest;
    private PetQuota[] quotas = [];
    private string? usageIdentity;

    private void SetupUsage()
    {
        var body = new StackPanel();
        var heading = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
        DockPanel.SetDock(filter, Dock.Right);
        heading.Children.Add(filter);
        heading.Children.Add(usageTitle);
        body.Children.Add(heading);
        // The shared viewport scrolls the whole card, including the header and timestamp.
        body.Children.Add(balances);
        updated.Margin = new Thickness(0, 8, 0, 0);
        body.Children.Add(updated);
        usage.Child = body;

        filter.SelectionChanged += (_, _) => RenderLimits();
        countdown.Tick += (_, _) => RenderLimits();
        panel.Closed += (_, _) => HideUsage();
    }

    private void HideUsage()
    {
        countdown.Stop();
        usageRequest?.Cancel();
        usageRequest?.Dispose();
        usageRequest = null;
        usageIdentity = null;
        usage.Visibility = Visibility.Collapsed;
        quotas = [];
        filter.Items.Clear();
        balances.Children.Clear();
    }

    private async Task ShowUsage()
    {
        usage.Visibility = Visibility.Visible;
        usageTitle.Text = main.PetText("pet.usage");
        updated.Visibility = filter.Visibility = Visibility.Collapsed;
        balances.Children.Add(PanelText(main.PetText("pet.usageLoading"), 11, FontWeights.Normal, PanelMuted));
        usageIdentity = pets.Identity;
        usageRequest = new CancellationTokenSource();
        var token = usageRequest.Token;
        PetQuota[] result;
        try {
            result = usageIdentity == null ? [] : await pets.ReadQuotas(usageIdentity, token);
        }
        catch (Exception) { result = []; }
        if (token.IsCancellationRequested) return;
        if (usageIdentity != pets.Identity) { panel.IsOpen = false; return; }
        quotas = result;
        balances.Children.Clear();
        if (quotas.Length == 0) {
            balances.Children.Add(PanelText(main.PetText("pet.noQuota"), 11, FontWeights.Normal, PanelMuted));
            return;
        }
        filter.Items.Add(main.PetText("pet.allRuntimes"));
        foreach (var runtime in quotas.Select(q => q.Runtime).Distinct()) filter.Items.Add(runtime);
        filter.SelectedIndex = 0;
        AutomationProperties.SetName(filter, main.PetText("pet.allRuntimes"));
        updated.Text = string.Format(main.PetText("pet.usageUpdated"), DateTime.Now.ToShortTimeString());
        updated.Visibility = filter.Visibility = Visibility.Visible;
        countdown.Start();
    }

    private void RenderLimits()
    {
        balances.Children.Clear();
        bool en = main.PetLanguage == "en";
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        foreach (var group in quotas.GroupBy(q => q.Runtime)) {
            if (filter.SelectedIndex > 0 && group.Key != (string)filter.SelectedItem) continue;
            foreach (var quota in group) {
                var title = group.Count() == 1 ? quota.Runtime : quota.Runtime + " · " + quota.ProfileId;
                var header = new DockPanel { Margin = new Thickness(0, 8, 0, 5) };
                if (quota.Limits.Length == 0) {
                    var missing = PanelText(main.PetText("pet.noQuota"), 11, FontWeights.Normal, PanelMuted);
                    DockPanel.SetDock(missing, Dock.Right);
                    header.Children.Add(missing);
                }
                header.Children.Add(PanelText(title, 13, FontWeights.SemiBold));
                balances.Children.Add(header);
                foreach (var limit in quota.Limits) {
                    var row = new DockPanel { Margin = new Thickness(0, 4, 0, 0) };
                    var low = limit.RemainingPercent <= 20;
                    var left = PanelText(string.Format(main.PetText("pet.usageLeft"), limit.RemainingPercent),
                        11, FontWeights.SemiBold, low ? Brushes.SaddleBrown : PanelInk);
                    DockPanel.SetDock(left, Dock.Right);
                    row.Children.Add(left);
                    row.Children.Add(PanelText(limit.Title(en), 11, FontWeights.Normal));
                    balances.Children.Add(row);
                    balances.Children.Add(new ProgressBar { Maximum = 100, Value = limit.RemainingPercent,
                        Height = 5, Margin = new Thickness(0, 4, 0, 4), Foreground = low ? Brushes.DarkOrange : Brushes.RoyalBlue });
                    if (limit.Countdown(en, now) is { } text)
                        balances.Children.Add(PanelText(text, 10, FontWeights.Normal, PanelMuted));
                }
            }
        }
    }
}
