#include "fos_cpu.h"

#include "sdkconfig.h"

#include "esp_private/esp_clk.h"

#if CONFIG_PM_ENABLE
#include "esp_pm.h"

static int s_mhz = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ;
static int s_idle_mhz = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ;

static void apply(void)
{
    esp_pm_config_t pm = {
        .max_freq_mhz = s_mhz,
        .min_freq_mhz = s_idle_mhz < s_mhz ? s_idle_mhz : s_mhz,
    };
    esp_pm_configure(&pm);
}

void fos_cpu_set_mhz(int mhz)
{
    if (mhz == s_mhz) return;
    s_mhz = mhz;
    apply();
}

void fos_cpu_set_idle_mhz(int mhz)
{
    s_idle_mhz = mhz;
    apply();
}
#else
void fos_cpu_set_mhz(int mhz) { (void)mhz; }
void fos_cpu_set_idle_mhz(int mhz) { (void)mhz; }
#endif

int fos_cpu_mhz(void)
{
    return (int)(esp_clk_cpu_freq() / 1000000);
}
