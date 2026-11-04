using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace Cae.Migrations.Postgres;

public class DesignTimeFactory : IDesignTimeDbContextFactory<CaeDbContext>
{
    public CaeDbContext CreateDbContext(string[] args)
    {
        var options = new DbContextOptionsBuilder<CaeDbContext>();
        DbProvider.Configure(options, DbProvider.Postgres, "Host=localhost;Database=cae_design;Username=postgres;Password=postgres");
        return new CaeDbContext(options.Options);
    }
}
